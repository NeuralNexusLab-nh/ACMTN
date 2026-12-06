"use strict";
const assert = require("node:assert/strict"), crypto = require("node:crypto"), http = require("node:http"), test = require("node:test");
const { Login, Registration } = require("@47ng/opaque-server");
const { createApp } = require("../server");
const validHash = "A".repeat(43), b64 = (value) => Buffer.from(value).toString("base64url"), from = (value) => Buffer.from(value, "base64url");
async function withServer(options, run) { const service = createApp(options), server = http.createServer(service.app); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const origin = `http://127.0.0.1:${server.address().port}`; try { await run(origin, service); } finally { service.close(); await new Promise(resolve => server.close(resolve)); } }
async function post(origin, path, body) { return fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function authenticate(origin, hash, pin) {
  const registration = new Registration(); const first = await post(origin, "/api/auth/register/start", { hash, request: b64(registration.start(pin)) }); assert.equal(first.status, 200); const begin = await first.json(); const record = registration.finish(pin, from(begin.response)); registration.free(); assert.equal((await post(origin, "/api/auth/register/finish", { nonce: begin.nonce, record: b64(record) })).status, 204);
  const login = new Login(); const loginStart = await post(origin, "/api/auth/login/start", { hash, request: b64(login.start(pin)) }); assert.equal(loginStart.status, 200); const challenge = await loginStart.json(); const finish = login.finish(pin, from(challenge.response)); const key = Buffer.from(login.getSessionKey()); login.free(); const session = await post(origin, "/api/auth/login/finish", { nonce: challenge.nonce, final: b64(finish) }); assert.equal(session.status, 200); return { ...(await session.json()), key };
}
async function loginAgain(origin, hash, pin) { const login = new Login(); const started = await post(origin, "/api/auth/login/start", { hash, request: b64(login.start(pin)) }); assert.equal(started.status, 200); const challenge = await started.json(); const final = login.finish(pin, from(challenge.response)); const key = Buffer.from(login.getSessionKey()); login.free(); const finished = await post(origin, "/api/auth/login/finish", { nonce: challenge.nonce, final: b64(final) }); assert.equal(finished.status, 200); return { ...(await finished.json()), key }; }
function proof(key, purpose, hash, messageHash = "", publicKey = "") { return crypto.createHmac("sha256", key).update(`${purpose}\n${hash}\n${messageHash}\n${publicKey}`).digest("base64url"); }
function transportKey(privateKey, remotePublicKey, messageHash, createdAt, purpose) { const ecdh = crypto.createECDH("prime256v1"); ecdh.setPrivateKey(privateKey); const shared = ecdh.computeSecret(remotePublicKey); return crypto.hkdfSync("sha256", shared, crypto.createHash("sha256").update(`${messageHash}|${createdAt}`).digest(), Buffer.from(`neutron/v2/${purpose}`), 32); }
function encryptTransport(remotePublicKey, messageHash, createdAt, purpose, payload) { const ecdh = crypto.createECDH("prime256v1"); const clientPublicKey = ecdh.generateKeys(); const nonce = crypto.randomBytes(12); const cipher = crypto.createCipheriv("aes-256-gcm", transportKey(ecdh.getPrivateKey(), remotePublicKey, messageHash, createdAt, purpose), nonce); return { clientPublicKey: b64(clientPublicKey), nonce: b64(nonce), ciphertext: b64(Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()])) }; }
function decryptTransport(privateKey, remotePublicKey, messageHash, createdAt, purpose, nonce, ciphertext) { const packed = from(ciphertext), decipher = crypto.createDecipheriv("aes-256-gcm", transportKey(privateKey, remotePublicKey, messageHash, createdAt, purpose), from(nonce)); decipher.setAuthTag(packed.subarray(-16)); return JSON.parse(Buffer.concat([decipher.update(packed.subarray(0, -16)), decipher.final()]).toString("utf8")); }

async function uploadWithTtl(origin, session, ttlSeconds) {
  const prepared = await (await post(origin, "/api/message/prepare", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "prepare", validHash) })).json();
  const content = { nonces: Array.from({ length: 3 }, () => b64(crypto.randomBytes(12))), ciphertext: b64(crypto.randomBytes(32)) };
  const outer = encryptTransport(from(prepared.publicKey), prepared.messageHash, prepared.createdAt, "upload", { v: 2, messageHash: prepared.messageHash, createdAt: prepared.createdAt, content, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) });
  const response = await post(origin, "/api/message", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "upload", validHash, prepared.messageHash, outer.clientPublicKey), messageHash: prepared.messageHash, ...outer });
  return { response, messageHash: prepared.messageHash };
}

test("TTL defaults to 15 seconds, accepts 1–86400 integer seconds and expires at receipt time", async t => withServer({}, async (origin, service) => {
  const session = await authenticate(origin, validHash, "TTL-test-PIN");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  try {
    const short = await uploadWithTtl(origin, session, 1);
    const standard = await uploadWithTtl(origin, session);
    const longest = await uploadWithTtl(origin, session, 86400);
    assert.equal(short.response.status, 202); assert.equal(standard.response.status, 202); assert.equal(longest.response.status, 202);
    const entries = [...service.rooms.values()].flat();
    assert.equal(entries.find(item => item.messageHash === short.messageHash).expiresAt, now + 1000);
    assert.equal(entries.find(item => item.messageHash === standard.messageHash).expiresAt, now + 15000);
    assert.equal(entries.find(item => item.messageHash === longest.messageHash).expiresAt, now + 86400000);
    t.mock.timers.setTime(now + 1000);
    let listed = await (await fetch(origin + "/api/room?hash=" + validHash)).json();
    assert.equal(listed.messages.length, 2);
    t.mock.timers.setTime(now + 7200000);
    const renewed = await loginAgain(origin, validHash, "TTL-test-PIN");
    assert.ok([...service.opaqueRecords.values()][0].expiresAt >= now + 86400000, "login must not shorten the record below the active message lifetime");
    listed = await (await fetch(origin + "/api/room?hash=" + validHash)).json();
    assert.deepEqual(listed.messages.map(item => item.messageHash), [longest.messageHash]);
    const recipient = crypto.createECDH("prime256v1"), clientPublicKey = b64(recipient.generateKeys());
    const claim = messageHash => post(origin, "/api/message/claim", { hash: validHash, sessionId: renewed.sessionId, messageHash, clientPublicKey, proof: proof(renewed.key, "download", validHash, messageHash, clientPublicKey) });
    assert.equal((await claim(short.messageHash)).status, 404);
    assert.equal((await claim(longest.messageHash)).status, 200);
    t.mock.timers.setTime(now + 86400000);
    assert.deepEqual((await (await fetch(origin + "/api/room?hash=" + validHash)).json()).messages, []);
  } finally { t.mock.timers.reset(); }
}));

test("server rejects invalid TTL even inside an otherwise authenticated encrypted upload", async () => withServer({}, async (origin, service) => {
  const session = await authenticate(origin, validHash, "TTL-test-PIN");
  for (const value of [null, "15", 0, -1, 1.5, 86401]) {
    const { response } = await uploadWithTtl(origin, session, value);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_ttl_seconds" });
  }
  assert.equal(service.rooms.size, 0);
}));

test("an unreadable OPAQUE setup value does not prevent startup", async () => withServer({ opaqueSetupValue: crypto.randomBytes(64).toString("base64url") }, async origin => { assert.equal((await fetch(`${origin}/`)).status, 200); }));
test("OPAQUE proves a PIN without POSTing it and grants a short RAM session", async () => withServer({}, async origin => { const session = await authenticate(origin, validHash, "correct horse battery staple"); assert.match(session.sessionId, /^[A-Za-z0-9_-]+$/); const prepared = await post(origin, "/api/message/prepare", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "prepare", validHash) }); assert.equal(prepared.status, 200); const body = await prepared.json(); assert.match(body.messageHash, /^[A-Za-z0-9_-]{43}$/); assert.match(body.publicKey, /^[A-Za-z0-9_-]{87}$/); assert.match(body.proof, /^[A-Za-z0-9_-]{43}$/); }));
test("an expired session can reauthenticate while the RAM-only OPAQUE record remains active", async () => withServer({ authTtlMs: 1000, opaqueRecordTtlMs: 30000, cleanupIntervalMs: 10 }, async origin => { const expired = await authenticate(origin, validHash, "PIN"); await new Promise(resolve => setTimeout(resolve, 1150)); const rejected = await post(origin, "/api/message/prepare", { hash: validHash, sessionId: expired.sessionId, proof: proof(expired.key, "prepare", validHash) }); assert.equal(rejected.status, 401); const renewed = await loginAgain(origin, validHash, "PIN"); const prepared = await post(origin, "/api/message/prepare", { hash: validHash, sessionId: renewed.sessionId, proof: proof(renewed.key, "prepare", validHash) }); assert.equal(prepared.status, 200); }));
test("message descriptors never contain encrypted content and invalid writes are rejected", async () => withServer({}, async origin => { const session = await authenticate(origin, validHash, "PIN"); const rejected = await post(origin, "/api/message", { hash: validHash, sessionId: session.sessionId }); assert.equal(rejected.status, 401); const listed = await fetch(`${origin}/api/room?hash=${validHash}`); assert.deepEqual(await listed.json(), { v: 2, messages: [] }); }));
test("P-256 transport keeps content out of descriptors and delivers it only to a fresh recipient key", async () => withServer({}, async origin => { const session = await authenticate(origin, validHash, "PIN"); const prepared = await post(origin, "/api/message/prepare", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "prepare", validHash) }); const upload = await prepared.json(); assert.equal(upload.proof, proof(session.key, "server-upload-key", validHash, upload.messageHash, `${upload.createdAt}\n${upload.publicKey}`)); const content = { nonces: [b64(crypto.randomBytes(12)), b64(crypto.randomBytes(12)), b64(crypto.randomBytes(12))], ciphertext: b64(crypto.randomBytes(32)) }; const outer = encryptTransport(from(upload.publicKey), upload.messageHash, upload.createdAt, "upload", { v: 2, messageHash: upload.messageHash, createdAt: upload.createdAt, content }); const sent = await post(origin, "/api/message", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "upload", validHash, upload.messageHash, outer.clientPublicKey), messageHash: upload.messageHash, ...outer }); assert.equal(sent.status, 202); const descriptors = await (await fetch(`${origin}/api/room?hash=${validHash}`)).json(); assert.deepEqual(descriptors.messages, [{ v: 2, messageHash: upload.messageHash, createdAt: upload.createdAt }]); const recipient = crypto.createECDH("prime256v1"), recipientPublicKey = recipient.generateKeys(); const claimed = await post(origin, "/api/message/claim", { hash: validHash, sessionId: session.sessionId, proof: proof(session.key, "download", validHash, upload.messageHash, b64(recipientPublicKey)), messageHash: upload.messageHash, clientPublicKey: b64(recipientPublicKey) }); assert.equal(claimed.status, 200); const delivery = await claimed.json(); assert.equal(delivery.proof, proof(session.key, "server-download-key", validHash, upload.messageHash, `${upload.createdAt}\n${delivery.publicKey}`)); assert.deepEqual(decryptTransport(recipient.getPrivateKey(), from(delivery.publicKey), upload.messageHash, upload.createdAt, "download", delivery.nonce, delivery.ciphertext).content, content); }));
test("rejects malformed room hashes and protects headers", async () => withServer({}, async origin => { assert.equal((await fetch(`${origin}/api/room?hash=bad`)).status, 404); const response = await fetch(`${origin}/`); assert.match(response.headers.get("content-security-policy"), /default-src 'self'/); assert.equal(response.headers.get("onion-location"), "http://ntrn6cdbm4n5knrezi5xv7arfy5lvowosfo4x7pw4ftlgv5bui54qvqd.onion/"); }));
test("fixed vanity link and header remain available while Tor status is reported separately", async () => {
  const onionUrl = "http://ntrn6cdbm4n5knrezi5xv7arfy5lvowosfo4x7pw4ftlgv5bui54qvqd.onion";
  let state = { enabled: true, state: "connecting", url: null };
  await withServer({ getOnionStatus: () => ({ ...state }) }, async origin => {
    assert.deepEqual(await (await fetch(`${origin}/api/onion`)).json(), state);
    assert.equal((await fetch(`${origin}/`)).headers.get("onion-location"), `${onionUrl}/`);
    state = { enabled: true, state: "ready", url: onionUrl };
    const response = await fetch(`${origin}/room?hash=${validHash}`);
    assert.equal(response.headers.get("onion-location"), `${onionUrl}/room?hash=${validHash}`);
    const onionHeader = await new Promise((resolve, reject) => { http.get(`${origin}/`, { headers: { Host: `${"a".repeat(56)}.onion` } }, response => { response.resume(); resolve(response.headers["onion-location"]); }).on("error", reject); });
    assert.equal(onionHeader, undefined);
    assert.deepEqual(await (await fetch(`${origin}/api/onion`)).json(), state);
    state = { enabled: true, state: "retrying", url: null };
    assert.equal((await fetch(`${origin}/`)).headers.get("onion-location"), `${onionUrl}/`);
    assert.deepEqual(await (await fetch(`${origin}/healthz`)).json(), { ok: true });
  });
});
