"use strict";
const HOST = "mglabs.dev";
const te = new TextEncoder(), td = new TextDecoder();
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const u32 = (...v) => { const o = new Uint8Array(v.length * 4), d = new DataView(o.buffer); v.forEach((x, i) => d.setUint32(i * 4, x, true)); return o; };
const b64 = a => btoa(String.fromCharCode(...a));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const EC = name => ({ name, namedCurve: "P-256" });

async function newJwk(name) {
  const k = await crypto.subtle.generateKey(EC(name), true, name === "ECDSA" ? ["sign", "verify"] : ["deriveBits"]);
  return crypto.subtle.exportKey("jwk", k.privateKey);
}
const jwkPub = j => cat(Uint8Array.of(4), ...[j.x, j.y].map(s => unb64(s.replace(/-/g, "+").replace(/_/g, "/"))));
async function hydrate(a) {
  return {
    sign: await crypto.subtle.importKey("jwk", a.sign, EC("ECDSA"), false, ["sign"]),
    box: await crypto.subtle.importKey("jwk", a.box, EC("ECDH"), false, ["deriveBits"]),
    pub: cat(jwkPub(a.sign), jwkPub(a.box)), hist: unb64(a.hist)
  };
}
async function signDER(key, data) {
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data));
  const int = v => { let i = 0; while (i < 31 && !v[i]) i++; v = v.slice(i); if (v[0] & 128) v = cat(Uint8Array.of(0), v); return cat(Uint8Array.of(2, v.length), v); };
  const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return cat(Uint8Array.of(48, body.length), body);
}
async function verifyDER(point, der, data) {
  let i = 2;
  const int = () => { const n = der[i + 1]; let v = der.slice(i + 2, i + 2 + n); i += 2 + n; while (v.length > 32) v = v.slice(1); return cat(new Uint8Array(32 - v.length), v); };
  const raw = cat(int(), int());
  const key = await crypto.subtle.importKey("raw", point, EC("ECDSA"), false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, data);
}
async function ecdh(priv, point) {
  const pub = await crypto.subtle.importKey("raw", point, EC("ECDH"), false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
}
// PKCS#8 wrapper for a bare 32-byte P-256 scalar (the rotating inbox key)
const importScalar = s => crypto.subtle.importKey("pkcs8", cat(Uint8Array.from(
  "3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420".match(/../g), h => parseInt(h, 16)), s), EC("ECDH"), false, ["deriveBits"]);
async function newInboxPair() {
  const j = await newJwk("ECDH");
  return { scalar: unb64(j.d.replace(/-/g, "+").replace(/_/g, "/")), point: jwkPub(j), priv: await crypto.subtle.importKey("jwk", j, EC("ECDH"), false, ["deriveBits"]) };
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
async function friendKey(keys, me, peer, peerPub) {
  const prk = await hmac(te.encode("PocketOS peers"), await ecdh(keys.box, peerPub.slice(65)));
  return hmac(prk, cat(u32(Math.min(me, peer), Math.max(me, peer)), Uint8Array.of(1)));
}
async function messageKey(priv, point, friend, op, from, to, local, epoch) {
  const prk = await hmac(friend, await ecdh(priv, point));
  return hmac(prk, cat(u32(0x37365350, op, from, to, local, epoch), Uint8Array.of(1)));
}
// Device layout is iv(12) | tag(16) | ciphertext
async function gcm(seal, key, type, from, to, local, data, index = 0, nonce = null) {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
  const iv = seal ? nonce || rand(12) : data.slice(0, 12);
  const p = { name: "AES-GCM", iv, additionalData: u32(type, from, to, local, index), tagLength: 128 };
  if (seal) { const o = new Uint8Array(await crypto.subtle.encrypt(p, k, data)); return cat(iv, o.slice(-16), o.slice(0, -16)); }
  return new Uint8Array(await crypto.subtle.decrypt(p, k, cat(data.slice(28), data.slice(12, 28))));
}
// CUSTOM1 layer: PBKDF2-HMAC-SHA256 (100000) + AES-256-GCM, base64(salt16 | iv12 | ciphertext | tag16)
const derived = new Map(), sendSalts = new Map();
async function subkey(pass, label) {
  const k = await crypto.subtle.importKey("raw", te.encode(pass), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, te.encode(label)));
}
async function customKey(pass) {
  if (!derived.has(pass)) derived.set(pass, await crypto.subtle.importKey("raw", await subkey(pass, "PocketOS text"), "AES-GCM", false, ["encrypt", "decrypt"]));
  return derived.get(pass);
}
// Older Cardputer builds stretch the same key with PBKDF2. The app reads both and replies in the kind it last received.
const usesOld = () => typeof localStorage !== "undefined" && !!localStorage.getItem("pc-old");
async function stretch(pass, salt, usage) {
  const base = await crypto.subtle.importKey("raw", te.encode(pass), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, base, 256));
}
const oldKey = async (pass, salt) => crypto.subtle.importKey("raw", await stretch(pass, salt, "text"), "AES-GCM", false, ["encrypt", "decrypt"]);
async function customSeal(pass, text, old = usesOld()) {
  if (!sendSalts.has(pass)) sendSalts.set(pass, rand(16));
  const salt = sendSalts.get(pass), iv = rand(12);
  const key = old ? await oldKey(pass, salt) : await customKey(pass);
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(text));
  return "CUSTOM1:" + b64(cat(salt, iv, new Uint8Array(out)));
}
async function customOpen(pass, wire) {
  const raw = unb64(wire.slice(8));
  const open = key => crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(16, 28) }, key, raw.slice(28));
  let out, old = false;
  try { out = await open(await customKey(pass)); }
  catch { out = await open(await oldKey(pass, raw.slice(0, 16))); old = true; }
  if (typeof localStorage !== "undefined") old ? localStorage.setItem("pc-old", "1") : localStorage.removeItem("pc-old");
  return td.decode(out);
}
// Voice and calls: the pairwise AES key is replaced by HMAC(passphrase audio key, pairwise key).
// The audio key is derived once per passphrase and cached as a CryptoKey.
const audioKeys = new Map();
function audioKey(pass) {
  const old = usesOld(), id = pass + old;
  if (!audioKeys.has(id)) audioKeys.set(id, (old ? stretch(pass, te.encode("PocketOS audio 1")) : subkey(pass, "PocketOS audio"))
    .then(bits => crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  return audioKeys.get(id);
}
const mixKey = async (pass, key) => pass ? new Uint8Array(await crypto.subtle.sign("HMAC", await audioKey(pass), key)) : key;
const inboxBinding = (uid, epoch, point) => cat(te.encode("PocketOS inbox 67"), u32(uid, epoch), point);
