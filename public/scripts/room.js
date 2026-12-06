import "/scripts/crypto.js";
await window.ACMTNCryptoReady;

const ROOM_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/;
let room, pollTimer;
const seen = new Set(), claiming = new Set(), ownMessageHashes = new Set();
const log = () => {};
const revealRoom = () => document.body.classList.add("room-ready");
const showError = (element, message) => { element.textContent = message; element.hidden = false; };
const clearError = (element) => { element.textContent = ""; element.hidden = true; };
const roomHashFromUrl = () => new URLSearchParams(location.search).get("hash") || "";
function readableUtc(value) { const date = new Date(value); return Number.isNaN(date.valueOf()) ? "" : `${String(date.getUTCDate()).padStart(2, "0")} ${date.toLocaleString("en", { month: "short", timeZone: "UTC" })} ${date.getUTCFullYear()}, ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`; }
function addMessage(payload) { const messages = document.getElementById("messages"), message = document.createElement("article"); message.className = `message${ownMessageHashes.has(payload.messageHash) ? " message-own" : ""}`; const meta = document.createElement("div"); meta.className = "message-meta"; const time = document.createElement("time"); time.dateTime = payload.timestampUtc; time.textContent = readableUtc(payload.timestampUtc); const body = document.createElement("div"); body.className = "message-body"; body.textContent = payload.message; meta.append(time); message.append(meta, body); messages.append(message); messages.scrollTop = messages.scrollHeight; log("display", { action: "Rendered decrypted message", time: time.textContent }); }
async function authenticateAgain() { await ACMTNCrypto.existingLogin(room); }
async function poll() {
  if (!room?.sessionId) return;
  try {
    const response = await fetch(`/api/room?hash=${encodeURIComponent(room.roomHash)}`, { cache: "no-store", credentials: "omit" }); if (!response.ok) throw new Error(); const envelope = await response.json(); log("request", { action: "Fetched active message descriptors", count: envelope.messages?.length || 0 });
    for (const descriptor of envelope.messages || []) { if (seen.has(descriptor.messageHash) || claiming.has(descriptor.messageHash)) continue; claiming.add(descriptor.messageHash); try { const payload = await ACMTNCrypto.claimMessage(room, descriptor); if (payload && typeof payload.message === "string" && typeof payload.timestampUtc === "string") { seen.add(descriptor.messageHash); addMessage(payload); } } catch (error) { if (error.message === "session_expired") await authenticateAgain(); } finally { claiming.delete(descriptor.messageHash); } }
    clearError(document.getElementById("message-error"));
  } catch { showError(document.getElementById("message-error"), "Connection lost. Retrying…"); }
}
async function deriveRoomAfterNavigation(pin, expectedHash) { let failure; for (const delay of [250, 500, 1000]) { await new Promise(resolve => setTimeout(resolve, delay)); try { const derived = await ACMTNCrypto.deriveRoom(pin); if (derived.roomHash !== expectedHash) throw new Error("wrong_room"); return derived; } catch (error) { if (error.message === "wrong_room") throw error; failure = error; } } throw failure; }
async function openRoom(pin) { const expectedHash = roomHashFromUrl(); if (!ACMTNCrypto.isAsciiPin(pin)) throw new Error("invalid_pin"); const derived = await deriveRoomAfterNavigation(pin, expectedHash); await ACMTNCrypto.authenticateRoom(derived); room = derived; document.getElementById("room-gate").hidden = true; document.getElementById("room-loading").hidden = true; document.getElementById("chat").hidden = false; revealRoom(); document.getElementById("message").focus(); poll(); pollTimer = setInterval(poll, 2000); }
function initialiseRoom() {
  const ttlInput = document.getElementById("message-ttl");
  ttlInput.value = "15";
  addEventListener("pageshow", () => { ttlInput.value = "15"; });
  if (!ROOM_HASH_PATTERN.test(roomHashFromUrl())) { location.replace("/404.html"); return; }
  const gatePin = document.getElementById("gate-pin"), gateError = document.getElementById("gate-error"), gateButton = document.getElementById("gate-enter"), gate = document.getElementById("room-gate"), loading = document.getElementById("room-loading"); let entryPin = null; try { entryPin = sessionStorage.getItem("acmtn:entry-pin"); sessionStorage.removeItem("acmtn:entry-pin"); } catch {}
  const enterRoom = async (pin = gatePin.value, automatic = false) => { if (gateButton.disabled) return; clearError(gateError); const original = gateButton.textContent; gateButton.disabled = true; if (automatic) { gate.hidden = true; loading.hidden = false; } else gateButton.textContent = "Preparing…"; try { await openRoom(pin); gatePin.value = ""; } catch (error) { loading.hidden = true; gate.hidden = false; revealRoom(); const messages = { wrong_room: "This PIN does not match this room.", invalid_pin: "Use 1–255 ASCII characters.", authentication_failed: "This room could not be authenticated. Check the PIN and try again." }; showError(gateError, messages[error.message] || "Secure room setup is unavailable in this browser. Try a current browser and try again."); gateButton.disabled = false; gateButton.textContent = original; } };
  gateButton.onclick = () => enterRoom(); gatePin.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); enterRoom(); } }); if (entryPin) enterRoom(entryPin, true); else { loading.hidden = true; gate.hidden = false; revealRoom(); gatePin.focus(); }
  const send = async () => { if (!room) return; const ttlInput = document.getElementById("message-ttl"), ttlSeconds = Number(ttlInput.value), input = document.getElementById("message"), formError = document.getElementById("message-error"), button = document.getElementById("send-message"), value = input.value; clearError(formError); if (!value.trim() || Array.from(value).length > 4000) return showError(formError, "Write a message of up to 4,000 characters."); if (!ttlInput.value.trim() || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) { ttlInput.focus(); return showError(formError, "TTL must be a whole number from 1 to 86,400 seconds."); } button.disabled = true; ttlInput.disabled = true; try { const messageHash = await ACMTNCrypto.sendMessage(room, { message: value }, { ttlSeconds }); ownMessageHashes.add(messageHash); input.value = ""; await poll(); } catch (error) { if (error.message === "session_expired") { try { await authenticateAgain(); await send(); return; } catch {} } showError(formError, "Message could not be sent. Try again."); } finally { button.disabled = false; ttlInput.disabled = false; input.focus(); } };
  document.getElementById("send-message").onclick = send; document.getElementById("message").addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); } }); addEventListener("pagehide", () => { if (pollTimer) clearInterval(pollTimer); });
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialiseRoom, { once: true }); else initialiseRoom();
