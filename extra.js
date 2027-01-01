"use strict";
const el = id => document.getElementById(id);
el("gear").onclick = () => { el("ring").value = S.ring || "classic"; el("repeats").value = S.repeats || 8;
  el("notify").textContent = S.push ? "Refresh notifications" : "Turn on notifications"; el("notify").disabled = !S.uid; el("settings").showModal(); };
el("close").onclick = () => { stopPreview(); el("settings").close(); };
el("ring").onchange = e => { S.ring = e.target.value; save(); };
el("repeats").onchange = e => { S.repeats = +e.target.value; save(); if (S.push) enableNotifications(); };
el("ringfile").onchange = e => {
  const file = e.target.files[0];
  if (!file || file.size > 1e6) return alert("Pick a sound under 1 MB");
  const r = new FileReader();
  r.onload = () => { try { localStorage.setItem("pc-ring", r.result); S.ring = el("ring").value = "custom"; save(); } catch { alert("Not enough storage for that sound"); } };
  r.readAsDataURL(file);
};
let previewTimer;
function stopPreview() { clearTimeout(previewTimer); stopRing(); }
el("preview").onclick = () => { stopPreview(); startRing(); previewTimer = setTimeout(stopRing, 4000); };
el("status").onclick = () => { if (S.uid && keys && !ready) connect(); };
el("mute").onclick = () => { if (call) { call.muted = !call.muted; el("mute").textContent = call.muted ? "Unmute" : "Mute"; } };
setInterval(() => {
  if (call?.state !== "active") { el("calltime").textContent = ""; if (!call) el("mute").textContent = "Mute"; return; }
  call.since ||= Date.now();
  const t = Math.floor((Date.now() - call.since) / 1000);
  el("calltime").textContent = Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
}, 500);
el("text").onkeydown = e => { if (e.key === "Enter") el("send").click(); };

// Voice messages
let recording = null;
el("mic").onclick = async () => {
  if (recording) return finishRecording();
  if (!ready || call) return note(call ? "End the call first" : "Not connected yet");
  const r = recording = { peer: +current, frames: [], state: { pcm: 0, index: 0 } };
  try {
    const stop = await capture(pcm => { if (recording !== r) return; r.frames.push(encodeFrame(r.state, pcm)); note("Recording " + Math.floor(r.frames.length / 50) + " s. Tap 🎤 to send."); if (r.frames.length >= 3000) finishRecording(); });
    if (recording !== r) return stop();
    r.stop = stop; el("mic").classList.add("rec");
  } catch (x) { recording = null; note("Microphone: " + x.message); }
};
function finishRecording() {
  const r = recording; recording = null; el("mic").classList.remove("rec"); r.stop?.(); note("");
  if (r.frames.length < 25) return note("Recording too short");
  const m = { local: new DataView(rand(4).buffer).getUint32(0) || 1, own: true, voice: 8, at: Math.floor(Date.now() / 1000), state: "sending",
    text: "Voice message (" + Math.ceil(r.frames.length / 50) + " s)" };
  recordings.set(m.local, cat(...r.frames));
  S.contacts[r.peer].msgs.push(m); save(); render();
  send(K.KEY, 8, r.peer, 0, m.local, 67);
}
// A recording that was still in memory when the app closed cannot be resent
for (const c of Object.values(S.contacts)) for (const m of c.msgs) if (m.own && m.voice && m.state === "sending") m.state = "failed";

// Photos: encrypted here, stored on your Worker, key sent inside the encrypted message
el("photo").onchange = async e => {
  const file = e.target.files[0], peer = +current; e.target.value = "";
  if (!file) return;
  try {
    note("Sending photo");
    const bmp = await createImageBitmap(file), scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas"); cv.width = bmp.width * scale; cv.height = bmp.height * scale;
    cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
    const jpg = await new Promise(done => cv.toBlob(done, "image/jpeg", 0.75));
    const raw = rand(32), iv = rand(12), key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    const body = cat(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, await jpg.arrayBuffer())));
    const id = Array.from(rand(16), b => b.toString(16).padStart(2, "0")).join("");
    const r = await fetch(S.relay + "/img?id=" + id, { method: "POST", body });
    if (!r.ok) throw new Error("Photo upload failed");
    sendText(peer, "[photo] " + id + " " + b64(raw)); note("");
  } catch (x) { note(x.message); }
};
const photos = new Map();
function photo(id, k) {
  if (!photos.has(id)) photos.set(id, (async () => {
    const r = await fetch(S.relay + "/img?id=" + id);
    if (!r.ok) throw new Error("Photo expired");
    const data = new Uint8Array(await r.arrayBuffer()), key = await crypto.subtle.importKey("raw", unb64(k), "AES-GCM", false, ["decrypt"]);
    return URL.createObjectURL(new Blob([await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12) }, key, data.slice(12))], { type: "image/jpeg" }));
  })());
  return photos.get(id);
}
render();
