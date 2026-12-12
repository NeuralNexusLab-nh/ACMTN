"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const { createDeltaNetProxy } = require("../lib/deltanet-proxy");

async function listen(handler, t) {
  const server = http.createServer(handler);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

test("only the DeltaNet host relays methods, session and public origin", async (t) => {
  const token = "a".repeat(43);
  const upstream = await listen(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers.host, upstream.host);
    assert.equal(req.headers.cookie, "__Host-dn=" + token);
    assert.equal(req.headers.origin, "https://deltanet.nxlabtw.com");
    assert.equal(req.headers["x-deltanet-origin"], "https://deltanet.nxlabtw.com");
    assert.equal(req.headers["x-forwarded-host"], undefined);
    assert.equal(req.url, "/api/echo?view=chat");
    assert.equal(Buffer.concat(chunks).toString(), "{}");
    res.writeHead(201, { "Set-Cookie": ["a=1; Secure", "b=2; Secure"], "Permissions-Policy": "microphone=(self)" });
    res.end("DeltaNet");
  }, t);
  const app = express();
  app.use(createDeltaNetProxy(upstream));
  app.get("/", (_req, res) => res.end("Neutron"));
  const relay = await listen(app, t);
  assert.equal(await (await fetch(relay)).text(), "Neutron");
  const response = await new Promise((resolve, reject) => {
    const request = http.request(new URL("/api/echo?view=chat", relay), {
      method: "POST",
      headers: {
        Host: "deltanet.nxlabtw.com", Origin: "https://deltanet.nxlabtw.com",
        Cookie: "__Host-dn=" + token + "; other=session", "X-Forwarded-Host": "ignored.example",
        "X-DeltaNet-Origin": "https://ignored.example", "Content-Type": "application/json",
      },
    }, resolve);
    request.on("error", reject);
    request.end("{}");
  });
  assert.equal(response.statusCode, 201);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "DeltaNet");
  assert.deepEqual(response.headers["set-cookie"], ["a=1; Secure", "b=2; Secure"]);
  assert.equal(response.headers["permissions-policy"], "microphone=(self)");
});
