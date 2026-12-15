"use strict";

const http = require("node:http");
const https = require("node:https");
const { pipeline } = require("node:stream");

const publicHost = "deltanet.nxlabtw.com";
const upstream = new URL("https://1024-agqxnv7lkh5i2o4fohpgzr2ccq.instabox.tech");
const forwarded = ["accept", "accept-encoding", "accept-language", "content-length", "content-type", "origin", "sec-fetch-site", "user-agent"];
const hopByHop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

function createDeltaNetProxy(target = upstream) {
  const transport = target.protocol === "https:" ? https : http;
  return (request, response, next) => {
    if (!/^deltanet\.nxlabtw\.com(?::443)?$/i.test(request.headers.host || "")) return next();
    response.setHeader("Cache-Control", "no-store");
    if (!["GET", "HEAD", "POST"].includes(request.method)) {
      response.setHeader("Allow", "GET, HEAD, POST");
      return response.status(405).end();
    }
    if (!request.url.startsWith("/") || request.url.startsWith("//")) return response.status(400).end();
    const headers = { "x-deltanet-origin": `https://${publicHost}` };
    for (const name of forwarded) {
      if (request.headers[name] !== undefined) headers[name] = request.headers[name];
    }
    const session = request.headers.cookie?.match(/(?:^|;\s*)(__Host-dn=[A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (session) headers.cookie = session;

    const relay = transport.request(target, {
      path: request.url, method: request.method, headers, signal: AbortSignal.timeout(20_000),
    }, (incoming) => {
      const excluded = new Set([...hopByHop, ...(incoming.headers.connection || "").toLowerCase().split(",").map((name) => name.trim())]);
      const result = { ...incoming.headers };
      for (const name of excluded) delete result[name];
      response.writeHead(incoming.statusCode, result);
      pipeline(incoming, response, () => {});
    });
    response.once("close", () => { if (!response.writableFinished) relay.destroy(); });
    request.once("error", () => relay.destroy());
    relay.once("error", () => {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.status(502).json({ error: "DeltaNet is temporarily unavailable." });
    });
    request.pipe(relay);
  };
}

module.exports = { createDeltaNetProxy };
