"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createOnionProxy, startWebsiteProxy, parseUpstream } = require("../lib/onion-proxy");
const hostname = "a".repeat(56) + ".onion", publicOrigin = `http://${hostname}`;
const hash = value => "'sha256-" + crypto.createHash("sha256").update(value).digest("base64") + "'";

async function fixture(run, options = {}) {
  let upstreamOrigin;
  const upstream = http.createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: upstreamOrigin + "/next?q=1" }); return res.end(); }
    if (req.url === "/external") { res.writeHead(302, { location: "https://outside.example/" }); return res.end(); }
    if (req.url === "/slow") return;
    if (req.url === "/large") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("x".repeat(5000)); }
    if (req.url === "/binary") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(Buffer.from([0, 255, 80, 19])); }
    if (req.url === "/echo") {
      const chunks = []; req.on("data", value => chunks.push(value)); req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "session=test; Domain=example.com; Path=/; Secure; HttpOnly" });
        res.end(JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() }));
      }); return;
    }
    const inline = `window.site=${JSON.stringify(upstreamOrigin + "/")};`;
    const csp = `default-src 'self'; script-src 'self' ${hash(inline)}; connect-src https:; style-src 'self' https://fonts.googleapis.com; upgrade-insecure-requests; report-uri https://reports.example/`;
    const html = `<html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><link rel="canonical" href="${upstreamOrigin}/"><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Test" rel="stylesheet"></head><body><a href="${upstreamOrigin}/next">Next</a><script>${inline}</script></body></html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp, "Content-Encoding": "gzip", "Report-To": '{"endpoints":[{"url":"https://reports.example"}]}' });
    res.end(zlib.gzipSync(html));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createOnionProxy({ upstream: upstreamOrigin, hostname, allowHttp: true, ...options });
  const server = http.createServer(proxy.handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try { await run({ origin, proxy, upstreamOrigin }); }
  finally { server.closeAllConnections(); upstream.closeAllConnections(); await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => upstream.close(resolve))]); }
}

test("proxy rewrites HTML, redirects, fonts and exact CSP hashes without unsafe-inline", async () => fixture(async ({ origin, upstreamOrigin, proxy }) => {
  const response = await fetch(origin + "/");
  assert.equal(response.status, 200);
  const html = await response.text(), csp = response.headers.get("content-security-policy");
  assert.ok(!html.includes(upstreamOrigin));
  assert.ok(html.includes(publicOrigin + "/next"));
  assert.ok(html.includes(publicOrigin + "/__onion_assets/fonts-css/css2"));
  assert.ok(!html.includes('rel="preconnect"'));
  assert.ok(!csp.includes("upgrade-insecure-requests"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.match(csp, /connect-src 'self'/);
  assert.ok(csp.includes(hash(`window.site=${JSON.stringify(publicOrigin + "/")};`)));
  assert.ok(html.includes(hash(`window.site=${JSON.stringify(publicOrigin + "/")};`)));
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("report-to"), null);
  const redirected = await fetch(origin + "/redirect", { redirect: "manual" });
  assert.equal(redirected.headers.get("location"), publicOrigin + "/next?q=1");
  assert.equal((await fetch(origin + "/external")).status, 502);
  const css = proxy.transform("url(https://fonts.gstatic.com/s/font.woff2)", "text/css");
  assert.match(css.body, /__onion_assets\/fonts-files\/s\/font\.woff2/);
  const escaped = proxy.transform(JSON.stringify({ url: upstreamOrigin + "/asset" }).replaceAll("/", "\\/"), "application/json");
  assert.ok(JSON.parse(escaped.body).url.startsWith(publicOrigin));
  assert.equal(proxy.transform(upstreamOrigin + ".attacker.example/", "text/plain").body, upstreamOrigin + ".attacker.example/");
}));

test("proxy forwards POST bytes and same-origin Origin but never forwards source IP headers", async () => fixture(async ({ origin, upstreamOrigin }) => {
  const response = await fetch(origin + "/echo", { method: "POST", headers: { Origin: publicOrigin, "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.1", Forwarded: "for=192.0.2.1", Referer: "https://private.example/" }, body: '{"hello":true}' });
  const body = await response.json();
  assert.equal(body.method, "POST");
  assert.equal(body.body, '{"hello":true}');
  assert.equal(body.headers.origin, publicOrigin); // Text response URLs are translated back.
  assert.equal(body.headers.host, new URL(upstreamOrigin).host);
  assert.equal(body.headers["x-forwarded-for"], undefined);
  assert.equal(body.headers.forwarded, undefined);
  assert.equal(body.headers.referer, undefined);
  assert.ok(!response.headers.get("set-cookie").includes("Domain="));
  assert.equal((await fetch(origin + "/echo", { method: "POST", headers: { Origin: "https://untrusted.example" } })).status, 403);
}));

test("proxy preserves binary bytes, enforces limits and reports upstream timeouts", async () => fixture(async ({ origin }) => {
  assert.deepEqual(Buffer.from(await (await fetch(origin + "/binary")).arrayBuffer()), Buffer.from([0, 255, 80, 19]));
  assert.equal((await fetch(origin + "/large")).status, 502);
  assert.equal((await fetch(origin + "/slow")).status, 504);
}, { timeoutMs: 150, maxTextBytes: 1000 }));

test("website proxy is opt-in and rejects insecure or malformed configuration", async () => {
  assert.equal(await startWebsiteProxy({}), null);
  for (const value of ["http://example.com", "https://user:secret@example.com", "https://example.com/path", "https://example.com/?target=x", "file:///tmp/private"]) assert.throws(() => parseUpstream(value));
  await assert.rejects(startWebsiteProxy({ NEUTRON_WEBSITE_ONION_UPSTREAM: "https://nxlabtw.com" }));
});
