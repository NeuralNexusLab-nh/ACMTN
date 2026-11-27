"use strict";

const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream");

const FONT_ROUTES = new Map([
  ["/__onion_assets/fonts-css", "https://fonts.googleapis.com"],
  ["/__onion_assets/fonts-files", "https://fonts.gstatic.com"]
]);
const REQUEST_HEADERS = new Set(["accept", "accept-language", "user-agent", "content-type", "content-length", "cookie", "authorization", "range"]);
const RESPONSE_HEADERS = new Set(["content-type", "content-encoding", "content-length", "content-range", "accept-ranges", "content-disposition", "allow", "www-authenticate"]);

function parseUpstream(value, allowHttp = false) {
  const url = new URL(value);
  if ((!allowHttp && url.protocol !== "https:") || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.hostname.endsWith(".onion")) throw Error("invalid_website_upstream");
  return url;
}
const inlineHash = value => "'sha256-" + crypto.createHash("sha256").update(value).digest("base64") + "'";

function createOnionProxy({ upstream, hostname, allowHttp = false, timeoutMs = 30000, maxTextBytes = 8 * 1024 * 1024 }) {
  const origin = parseUpstream(upstream, allowHttp);
  if (!/^[a-z2-7]{56}\.onion$/.test(hostname || "")) throw Error("invalid_website_hostname");
  const publicOrigin = `http://${hostname}`;
  const routes = new Map([["", origin.origin], ...FONT_ROUTES]);
  const rewriteRoutes = new Map(routes);
  if (origin.hostname === "nxlabtw.com") rewriteRoutes.set("legacy-homepage", "http://nxlabtwhcegzi5f65qb6ri4iv72rtdp5q7s4w457pahcohtmegjregqd.onion");
  const rewrite = value => {
    let result = value;
    for (const [routePrefix, target] of rewriteRoutes) {
      const prefix = routePrefix === "legacy-homepage" ? "" : routePrefix;
      // Match a complete authority, never an attacker-controlled lookalike domain.
      for (const address of [target, target.replace(/^https?:/, ""), target.replaceAll("/", "\\/")]) {
        const replacement = address.includes("\\/") ? (publicOrigin + prefix).replaceAll("/", "\\/") : publicOrigin + prefix;
        const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        result = result.replace(new RegExp(escaped + "(?=[/\\\\\\s\"'<>);?#]|$)", "g"), replacement);
      }
    }
    return result;
  };
  function policy(value, hashes = new Map()) {
    const parts = rewrite(value).split(";").map(part => part.trim()).filter(Boolean)
      .filter(part => !/^(upgrade-insecure-requests|report-uri|report-to)\b/i.test(part));
    const filtered = parts.map(part => /^connect-src\b/i.test(part) ? "connect-src 'self'" : part);
    if (!filtered.some(part => /^connect-src\b/i.test(part))) filtered.push("connect-src 'self'");
    let result = filtered.join("; ");
    for (const [before, after] of hashes) result = result.replaceAll(before, after);
    return result;
  }
  function transform(text, contentType, csp) {
    const hashes = new Map();
    if (/html/i.test(contentType)) {
      for (const match of text.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
        const rewritten = rewrite(match[2]);
        if (rewritten !== match[2]) hashes.set(inlineHash(match[2]), inlineHash(rewritten));
      }
    }
    let body = rewrite(text);
    if (/html/i.test(contentType)) {
      body = body.replace(/<link\b[^>]*\brel\s*=\s*["'][^"']*\b(?:preconnect|dns-prefetch)\b[^"']*["'][^>]*>/gi, "");
      body = body.replace(/<meta\b[^>]*>/gi, tag => {
        if (/http-equiv\s*=\s*["'](?:onion-location|refresh)["']/i.test(tag)) return "";
        if (!/http-equiv\s*=\s*["']Content-Security-Policy["']/i.test(tag)) return tag;
        return tag.replace(/(\bcontent\s*=\s*)(["'])([\s\S]*?)\2/i, (_all, key, quote, value) => key + quote + policy(value, hashes) + quote);
      });
      for (const [before, after] of hashes) body = body.replaceAll(before, after);
    }
    return { body, csp: csp ? policy(csp, hashes) : "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" };
  }
  const fail = (res, status) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
    res.end(`<!doctype html><html lang="en"><title>${status}</title><h1>${status === 504 ? "Website timed out" : status === 400 ? "Invalid request" : status === 403 ? "Request blocked" : "Website unavailable"}</h1><p>Please try again later.</p></html>`);
  };
  const handler = (req, res) => {
    if (!req.url?.startsWith("/") || req.url.startsWith("//") || !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(req.method)) return fail(res, 400);
    let requested;
    try { requested = new URL(req.url, publicOrigin); } catch { return fail(res, 400); }
    if (requested.origin !== publicOrigin) return fail(res, 400);
    if (req.headers.origin && req.headers.origin !== publicOrigin) return fail(res, 403);
    let target = new URL(requested.pathname + requested.search, origin);
    for (const [prefix, destination] of FONT_ROUTES) {
      if (requested.pathname === prefix || requested.pathname.startsWith(prefix + "/")) {
        if (!["GET", "HEAD"].includes(req.method)) return fail(res, 403);
        target = new URL((requested.pathname.slice(prefix.length) || "/") + requested.search, destination);
      }
    }
    if (![...routes.values()].includes(target.origin)) return fail(res, 403);
    const headers = { "accept-encoding": "identity", host: target.host };
    for (const [name, value] of Object.entries(req.headers)) if (REQUEST_HEADERS.has(name)) headers[name] = value;
    if (target.origin !== origin.origin) { delete headers.cookie; delete headers.authorization; }
    if (req.headers.origin) headers.origin = origin.origin;
    const transport = target.protocol === "https:" ? https : http;
    const upstreamRequest = transport.request(target, { method: req.method, headers }, upstreamResponse => {
      const outgoing = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" };
      for (const [name, value] of Object.entries(upstreamResponse.headers)) if (RESPONSE_HEADERS.has(name)) outgoing[name] = value;
      if (upstreamResponse.headers.location) {
        const redirect = new URL(upstreamResponse.headers.location, target);
        const entry = [...routes].find(([, destination]) => destination === redirect.origin);
        if (!entry) { upstreamResponse.resume(); return fail(res, 502); }
        outgoing.location = publicOrigin + entry[0] + redirect.pathname + redirect.search + redirect.hash;
      }
      if (upstreamResponse.headers["set-cookie"] && target.origin === origin.origin)
        outgoing["set-cookie"] = upstreamResponse.headers["set-cookie"].map(cookie => cookie.replace(/;\s*Domain=[^;]*/gi, ""));
      const contentType = String(outgoing["content-type"] || "");
      const textual = /^(text\/|application\/(?:javascript|json|ld\+json|xml|xhtml\+xml))|^image\/svg\+xml/i.test(contentType);
      const csp = upstreamResponse.headers["content-security-policy"];
      if (!textual || req.method === "HEAD" || [204, 304].includes(upstreamResponse.statusCode)) {
        if (csp) outgoing["content-security-policy"] = policy(csp);
        res.writeHead(upstreamResponse.statusCode, outgoing);
        pipeline(upstreamResponse, res, () => {});
        return;
      }
      let stream = upstreamResponse;
      const encoding = upstreamResponse.headers["content-encoding"];
      if (encoding) {
        const decompress = encoding === "br" ? zlib.createBrotliDecompress() : encoding === "gzip" ? zlib.createGunzip() : encoding === "deflate" ? zlib.createInflate() : null;
        if (!decompress) { upstreamResponse.resume(); return fail(res, 502); }
        stream = decompress; pipeline(upstreamResponse, decompress, () => {});
      }
      let size = 0; const chunks = [];
      stream.on("data", chunk => {
        size += chunk.length;
        if (size > maxTextBytes) { stream.destroy(); upstreamResponse.destroy(); fail(res, 502); }
        else chunks.push(chunk);
      });
      stream.on("error", () => fail(res, 502));
      stream.on("end", () => {
        if (res.destroyed || res.writableEnded) return;
        const result = transform(Buffer.concat(chunks).toString("utf8"), contentType, csp);
        delete outgoing["content-encoding"];
        outgoing["content-length"] = Buffer.byteLength(result.body);
        outgoing["content-security-policy"] = result.csp;
        res.writeHead(upstreamResponse.statusCode, outgoing);
        res.end(result.body);
      });
    });
    upstreamRequest.setTimeout(timeoutMs, () => { upstreamRequest.destroy(); fail(res, 504); });
    upstreamRequest.on("error", () => fail(res, 502));
    req.on("aborted", () => upstreamRequest.destroy());
    res.on("close", () => { if (!res.writableFinished) upstreamRequest.destroy(); });
    req.pipe(upstreamRequest);
  };
  return { handler, publicOrigin, transform };
}

async function startWebsiteProxy(env = process.env) {
  const upstream = env.NEUTRON_WEBSITE_ONION_UPSTREAM;
  const seed = env.NEUTRON_WEBSITE_ONION_SEED;
  const secretKey = env.NEUTRON_WEBSITE_ONION_SECRET_KEY;
  const hostname = env.NEUTRON_WEBSITE_ONION_HOSTNAME?.trim().toLowerCase();
  if (!upstream && !seed && !secretKey && !hostname) return null;
  const { onionIdentity, vanityIdentity } = require("./onion");
  const identity = secretKey || hostname ? vanityIdentity(secretKey, hostname) : onionIdentity(seed);
  const proxy = createOnionProxy({ upstream: upstream || "https://nxlabtw.com", hostname: identity.hostname });
  const server = http.createServer(proxy.handler);
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    service: { name: "website", seed, secretKey, hostname, port: server.address().port, required: true },
    upstream: parseUpstream(upstream || "https://nxlabtw.com").origin,
    async stop() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  };
}
module.exports = { createOnionProxy, startWebsiteProxy, parseUpstream };
