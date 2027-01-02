"use strict";
const $ = id => document.getElementById(id);
const OP = { SEARCH: 2, REQUEST: 3, ACCEPT: 4, DENY: 5, REMOVE: 6, TEXT: 7, READ: 10, END: 14 };
const K = { OK: 0, ERROR: 1, PROFILE: 2, FRIEND: 3, FOUND: 4, INCOMING: 5, OUTGOING: 6, REMOVED: 7, MESSAGE: 8, DELIVERED: 9, SEEN: 10, OFFER: 12,
  KEY: 32, ACK: 35, READY: 37, EVENT: 38, PULSE: 40, PREKEY: 41 };
let S = JSON.parse(localStorage.getItem("pc") || "null") || { relay: window.RELAY_URL, contacts: {} };
let keys, ws, inbox, epoch = 0, ready = false, publishing = false, current = 0, retry = 1000, timer, pulse, queue = Promise.resolve();
const save = () => localStorage.setItem("pc", JSON.stringify(S));
let noteTimer;
const note = t => { $("note").textContent = t; clearTimeout(noteTimer); if (t) noteTimer = setTimeout(() => { $("note").textContent = ""; }, 8000); };
const status = (t, on) => { $("status").textContent = t; $("status").className = on ? "on" : ""; };

function pack(kind, op, peer = 0, id = 0, local = 0, aux = 0, name = "", data = new Uint8Array()) {
  const n = te.encode(name);
  return cat(Uint8Array.of(kind, op), u32(peer, id, local, 0, aux), Uint8Array.of(n.length), n, data);
}
function unpack(a) {
  const d = new DataView(a.buffer, a.byteOffset), g = i => d.getUint32(i, true), n = a[22];
  return { kind: a[0], op: a[1], peer: g(2), id: g(6), local: g(10), stamp: g(14), aux: g(18), name: td.decode(a.slice(23, 23 + n)), data: a.slice(23 + n) };
}
const send = (...a) => { if (ws && ws.readyState === 1) ws.send(pack(...a)); };

async function post(route, body) {
  const r = await fetch(S.relay + "/cardputer/" + route, { method: "POST", body, headers: { "Content-Type": "application/octet-stream" } });
  return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()) };
}
function failure(r) {
  const m = r.bytes.length >= 23 && r.bytes[0] === K.ERROR ? td.decode(unpack(r.bytes).data) : "Server refused (" + r.status + ")";
  return new Error(m);
}
async function signin(register, name = "", invite = "") {
  const c = await post("challenge", new Uint8Array());
  if (c.bytes.length !== 32) throw failure(c);
  const n = te.encode(name), v = te.encode(invite);
  const body = cat(keys.pub, c.bytes, Uint8Array.of(n.length), n, Uint8Array.of(v.length), v);
  const route = register ? "register" : "session";
  const sig = await signDER(keys.sign, cat(te.encode(HOST + "/cardputer/" + route), body));
  const r = await post(route, cat(body, sig));
  if (r.bytes.length < 23 || r.bytes[0] !== K.PROFILE) throw failure(r);
  const p = unpack(r.bytes);
  if (S.uid && S.uid !== p.peer) throw new Error("Server returned a different account");
  S.uid = p.peer; S.name = p.name; save();
  return td.decode(p.data);
}
function pushId() {
  if (!S.pushId) { S.pushId = Array.from(rand(16), b => b.toString(16).padStart(2, "0")).join(""); save(); }
  return S.pushId;
}
async function enableNotifications() {
  try {
    if (!S.push && !confirm("To notify you while the app is closed, your Cloudflare Worker will store your account signing key. It cannot read messages, but it can act as your account. Continue?")) return;
    if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are blocked in Chrome settings");
    await navigator.serviceWorker.register("sw.js?relay=" + encodeURIComponent(S.relay) + "&id=" + pushId());
    const reg = await navigator.serviceWorker.ready;
    const key = await (await fetch(S.relay + "/push/key?id=" + pushId())).text();
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(key.replace(/-/g, "+").replace(/_/g, "/")) });
    const r = await fetch(S.relay + "/push/on?id=" + pushId(), { method: "POST", body: JSON.stringify({ sub: sub.endpoint, sign: S.sign, pub: [...keys.pub], repeats: S.repeats || 8 }) });
    if (!r.ok) throw new Error(await r.text());
    S.push = true; save(); render(); note("Notifications are on");
  } catch (x) { note(x.message); }
}
async function connect() {
  clearTimeout(timer);
  if (ws) { ws.onclose = null; endCall(false); ws.close(); }
  ready = false; epoch = 0; publishing = false; status("Connecting");
  try {
    const token = await signin(false);
    if (S.push && document.hidden && !call) return;
    ws = new WebSocket(S.relay.replace(/^http/, "ws") + "/cardputer/live?id=" + pushId(), ["pocket", token]);
    ws.binaryType = "arraybuffer";
    ws.onmessage = e => { const s = ws; queue = queue.then(() => s === ws && handle(new Uint8Array(e.data))).catch(x => { note(x.message || "Could not process a packet"); s.close(); }); };
    ws.onclose = e => { ready = false; endCall(false); clearInterval(pulse); if (e.code === 4000) { status("Open elsewhere"); return; } note("Connection lost, retrying"); reconnect(); };
    ws.onopen = () => { clearInterval(pulse); pulse = setInterval(() => send(K.PULSE, 0), 20000); };
  } catch (x) { note(x.message); reconnect(); }
}
function reconnect() { status("Offline"); timer = setTimeout(connect, retry); retry = Math.min(retry * 2, 60000); }

async function onReady(p) {
  if (p.id && p.id > epoch) { inbox = await importScalar(await gcm(false, keys.hist, 240, S.uid, S.uid, p.id, p.data)); epoch = p.id; }
  if (p.local && !publishing) {
    const e = await newInboxPair(), next = p.id + 1;
    const sealed = await gcm(true, keys.hist, 240, S.uid, S.uid, next, e.scalar);
    const sig = await signDER(keys.sign, inboxBinding(S.uid, next, e.point));
    publishing = true;
    send(K.PREKEY, 0, S.uid, p.id, 0, 0, "", cat(sealed, e.point, sig));
    return;
  }
  publishing = false;
  if (!epoch) return;
  ready = true; retry = 1000; status("Online", true); note("");
  for (const [id, c] of Object.entries(S.contacts)) for (const m of c.msgs) if (m.own && !m.voice && m.state === "sending") send(K.KEY, OP.TEXT, +id, 0, m.local, 67);
}
function contact(id, name, pubBytes) {
  const pub = b64(pubBytes), c = S.contacts[id] || (S.contacts[id] = { msgs: [], pub });
  if (c.pub !== pub) throw new Error("Security warning: the key for " + name + " changed");
  if (name) c.name = name;
  return c;
}
const findMsg = (peer, test) => (S.contacts[peer]?.msgs || []).find(test);

async function onKey(p) {
  const m = findMsg(p.peer, x => x.own && x.local === p.local && x.state === "sending");
  if (!m) return;
  const pub = p.data.slice(0, 130), point = p.data.slice(130, 195);
  contact(p.peer, p.name, pub);
  if (!await verifyDER(pub.slice(0, 65), p.data.slice(195), inboxBinding(p.peer, p.aux, point))) throw new Error("Could not verify contact");
  const friend = await friendKey(keys, S.uid, p.peer, pub), e = await newInboxPair(), op = p.op;
  const key = await messageKey(e.priv, point, friend, op, S.uid, p.peer, m.local, p.aux);
  const wrap = await gcm(true, keys.hist, 192 + op, S.uid, p.peer, m.local, key);
  if (m.voice) { sendVoice(p.peer, m, key, cat(e.point, wrap), p.aux).catch(x => { m.state = "failed"; note(x.message); save(); render(); }); return; }
  const body = await gcm(true, key, OP.TEXT, S.uid, p.peer, m.local, te.encode(m.wire || m.text));
  send(K.OK, OP.TEXT, p.peer, 0, m.local, p.aux, "", cat(e.point, wrap, body));
}
async function openEnvelope(flag, op, from, to, local, friend, rest) {
  let key = friend, wrap = new Uint8Array();
  if (flag === 2) { key = await gcm(false, keys.hist, 192 + op, from, to, local, rest.slice(0, 60)); rest = rest.slice(60); }
  else if (flag) {
    const gen = new DataView(rest.buffer, rest.byteOffset).getUint32(0, true);
    if (gen !== epoch) throw new Error("old key");
    key = await messageKey(inbox, rest.slice(4, 69), friend, op, from, to, local, gen); rest = rest.slice(69);
    wrap = await gcm(true, keys.hist, 192 + op, from, to, local, key);
  }
  return { key, rest, wrap };
}
// Returns the history wrap that the server needs in the ACK
async function onMessage(p) {
  const pub = p.data.slice(0, 130), c = contact(p.peer, p.name, pub);
  const own = p.aux & 1, from = own ? S.uid : p.peer, to = own ? p.peer : S.uid;
  let wrap, text;
  try {
    const friend = await friendKey(keys, S.uid, p.peer, pub);
    const e = await openEnvelope(p.aux & 6, p.op, from, to, p.local, friend, p.data.slice(130));
    wrap = e.wrap;
    text = td.decode(await gcm(false, e.key, p.op, from, to, p.local, e.rest));
    if (p.op !== OP.TEXT) text = "Voice message (" + text + " s)";
  } catch { throw new Error("Unreadable message from " + p.name + ". Did you restore an old backup?"); }
  if (!c.msgs.some(m => m.mid === p.id)) {
    const m = { mid: p.id, local: p.local, own: !!own, text, voice: p.op !== OP.TEXT, at: p.stamp, state: own ? "sent" : "new" };
    if (p.op === OP.TEXT && text.startsWith("CUSTOM1:")) { m.wire = text; m.text = LOCKED; await unlock(m, passes()[p.peer]); }
    c.msgs.push(m);
  }
  return wrap;
}
async function apply(p) {
  let ackData = new Uint8Array();
  if (await voicePacket(p)) return ackData;
  if (p.kind === K.MESSAGE) ackData = await onMessage(p);
  else if ([K.FRIEND, K.INCOMING, K.OUTGOING].includes(p.kind) && p.peer) {
    contact(p.peer, p.name, p.data).state = p.kind === K.FRIEND ? "friend" : p.kind === K.INCOMING ? "incoming" : "outgoing";
  } else if (p.kind === K.REMOVED) { if (S.contacts[p.peer]) S.contacts[p.peer].state = "removed"; }
  else if (p.kind === K.DELIVERED) { const m = findMsg(p.peer, x => x.mid === p.id); if (m && m.state !== "read") m.state = "delivered"; }
  else if (p.kind === K.SEEN) for (const m of S.contacts[p.peer]?.msgs || []) if (m.own && m.mid <= p.id) m.state = "read";
  return ackData;
}
async function handle(a) {
  if (a[0] === K.EVENT) {
    const eid = new DataView(a.buffer).getUint32(1, true);
    const data = await apply(unpack(a.slice(5)));
    save(); send(K.ACK, 0, 0, eid, 0, 0, "", data); render(); return;
  }
  if (a.length < 23) return;
  const p = unpack(a);
  if (await voicePacket(p)) return;
  if (p.kind === K.READY) await onReady(p);
  else if (p.kind === K.KEY) await onKey(p);
  else if (p.kind === K.FOUND) {
    if (!p.peer) note("No user with that name");
    else { contact(p.peer, p.name, p.data); send(K.OK, OP.REQUEST, p.peer); }
  } else if (p.kind === K.OK && (p.op === OP.TEXT || p.op === 8)) {
    const m = findMsg(p.peer, x => x.own && x.local === p.local);
    if (m) { m.mid = p.id; if (m.state === "sending") m.state = "sent"; }
  } else if (p.kind === K.ERROR) {
    const text = td.decode(p.data), m = (p.op === OP.TEXT || p.op === 8) && findMsg(p.peer, x => x.own && x.local === p.local);
    if (m && !m.voice && text === "Retrying delivery") setTimeout(() => send(K.KEY, OP.TEXT, p.peer, 0, m.local, 67), 1500);
    else { if (m) m.state = "failed"; note(text); }
  } else await apply(p);
  save(); render();
}

function button(label, fn) { const b = document.createElement("button"); b.textContent = label; b.onclick = fn; return b; }
function render() {
  const inside = !!S.uid, c = S.contacts[current];
  $("auth").hidden = inside; $("home").hidden = !inside || !!c; $("chat").hidden = !c;
  $("me").textContent = S.name || "Pocket Chat";
  if (!inside) return;
  $("friends").replaceChildren(...Object.entries(S.contacts).filter(([, f]) => f.state && f.state !== "removed").map(([id, f]) => {
    const row = document.createElement("div"); row.className = "row";
    const unread = f.msgs.filter(m => m.state === "new").length;
    row.append(button(f.name + (unread ? " (" + unread + ")" : "") + (f.state === "friend" ? "" : " · " + f.state), () => { if (f.state === "friend") { current = id; render(); } }));
    if (f.state === "incoming") row.append(button("Accept", () => send(K.OK, OP.ACCEPT, +id)), button("Deny", () => send(K.OK, OP.DENY, +id)));
    else row.append(button("Remove", () => send(K.OK, OP.REMOVE, +id)));
    return row;
  }));
  if (!c) return;
  $("peer").textContent = (passes()[current] ? "🔒 " : "🔓 ") + c.name;
  $("pass").placeholder = passes()[current] ? "Secret passphrase is set" : "Secret passphrase (8+ characters)";
  $("unset").hidden = !passes()[current];
  $("badge").textContent = passes()[current] ? "🔒 Zero-knowledge lock: text, voice and calls" : "🔓 Passphrase lock off";
  $("log").replaceChildren(...c.msgs.slice().sort((a, b) => a.at - b.at).map(m => {
    const d = document.createElement("div"); d.className = "msg" + (m.own ? " own" : ""); d.textContent = m.text;
    const pic = /^\[photo\] ([0-9a-f]{32}) ([A-Za-z0-9+/=]{44})$/.exec(m.text);
    if (pic) { d.textContent = ""; const img = new Image(); img.alt = "Photo"; img.onload = () => { $("log").scrollTop = $("log").scrollHeight; }; photo(pic[1], pic[2]).then(u => { img.src = u; }, x => { img.alt = x.message; }); d.append(img); }
    const s = document.createElement("small"); s.textContent = (m.locked ? "🔒 " : "") + new Date(m.at * 1000).toLocaleString() + (m.own ? " · " + m.state : ""); d.append(s); if (m.voice && m.mid) d.prepend(button("▶ Play ", () => playVoice(+current, m))); return d;
  }));
  $("log").scrollTop = $("log").scrollHeight;
  const last = Math.max(0, ...c.msgs.filter(m => m.state === "new").map(m => m.mid));
  if (last && ready && !document.hidden) { send(K.OK, OP.READ, +current, last); c.msgs.forEach(m => { if (m.state === "new") m.state = "seen"; }); save(); }
}
async function start() {
  if (!S.sign) return;
  keys = await hydrate(S);
  for (const pass of Object.values(passes())) { audioKey(pass); customSeal(pass, "x"); }
  if (S.uid) connect();
}
async function auth(register) {
  try {
    S.relay = $("relay").value.trim().replace(/\/$/, "");
    const name = $("name").value.trim();
    if (register && !/^[A-Za-z0-9_]{1,20}$/.test(name)) throw new Error("Username: 1-20 letters, digits or _");
    if (!S.sign) {
      if (!register) throw new Error("No keys here. Import a backup or register.");
      Object.assign(S, { sign: await newJwk("ECDSA"), box: await newJwk("ECDH"), hist: b64(rand(32)) });
      save();
    }
    keys = await hydrate(S);
    note("Signing in");
    await signin(register, register ? name : "", register ? $("invite").value.trim() : "");
    note(""); render(); await start();
  } catch (x) { note(x.message); }
}
$("relay").value = S.relay || window.RELAY_URL;
$("register").onclick = () => auth(true);
$("login").onclick = () => auth(false);
$("add").onclick = () => { if (!ready) return note("Not connected yet"); send(K.OK, OP.SEARCH, 0, 0, 0, 0, $("find").value.trim()); $("find").value = ""; };
$("notify").onclick = enableNotifications;
document.addEventListener("pointerdown", () => speaker(), { once: true });
$("lock").onclick = async () => {
  const value = $("pass").value;
  if (value.length < 8 || te.encode(value).length > 64) return note("Use 8 to 64 characters");
  $("pass").value = ""; await setPass(current, value); note("Text, photos, voice notes and calls in this chat are now passphrase-locked");
};
$("unset").onclick = () => { if (confirm("Remove the passphrase? New messages will not be double encrypted.")) setPass(current, ""); };
$("call").onclick = startCall;
$("answer").onclick = answerCall;
$("hangup").onclick = () => endCall(true);
$("back").onclick = () => { current = 0; render(); };
const passes = () => JSON.parse(localStorage.getItem("pc-pass") || "{}");
const LOCKED = "🔒 Locked message: enter the secret passphrase";
async function unlock(m, pass) {
  if (!pass) return;
  try { m.text = await customOpen(pass, m.wire); m.locked = true; } catch { m.text = "🔒 Wrong secret passphrase"; }
}
async function setPass(peer, pass) {
  const all = passes();
  if (pass) { all[peer] = pass; await Promise.all([audioKey(pass), customSeal(pass, "x")]); } else delete all[peer];
  localStorage.setItem("pc-pass", JSON.stringify(all));
  for (const m of S.contacts[peer].msgs) if (!m.own && m.wire && !m.locked) await unlock(m, pass);
  save(); render();
}
async function sendText(peer, text) {
  const c = S.contacts[peer];
  if (!text || !c) return false;
  const pass = passes()[peer];
  if (te.encode(text).length > (pass ? 310 : 480)) { note("Message is over " + (pass ? 310 : 480) + " bytes"); return false; }
  const m = { local: new DataView(rand(4).buffer).getUint32(0) || 1, own: true, text, at: Math.floor(Date.now() / 1000), state: "sending" };
  if (pass) { m.wire = await customSeal(pass, text); m.locked = true; }
  c.msgs.push(m); save(); render();
  if (ready) send(K.KEY, OP.TEXT, peer, 0, m.local, 67);
  return true;
}
$("send").onclick = async () => { const box = $("text"), value = box.value; if (await sendText(+current, value.trim()) && box.value === value) box.value = ""; };
$("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(S)], { type: "application/json" }));
  a.download = "pocket-chat-backup.json"; a.click(); URL.revokeObjectURL(a.href);
};
$("import").onchange = async e => {
  try {
    const data = JSON.parse(await e.target.files[0].text());
    if (!data.sign || !data.box || !data.hist || !data.contacts) throw new Error("Not a Pocket Chat backup");
    await hydrate(data);
    if (S.sign && !confirm("Replace the account on this phone?")) return;
    S = data; save(); location.reload();
  } catch (x) { note(x.message); }
};
document.addEventListener("visibilitychange", () => { if (document.hidden && S.push && !call && ws) { ws.onclose = null; ws.close(); ws = null; ready = false; clearTimeout(timer); clearInterval(pulse); status("Offline"); return; } if (!document.hidden) { render(); if (S.uid && keys && (!ws || ws.readyState > 1)) connect(); } });
render(); start().catch(x => note(x.message));
