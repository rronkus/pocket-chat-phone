"use strict";
const STEPS = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function adpcm(st, code) {
  const s = STEPS[st.index], d = (s >> 3) + (code & 4 ? s : 0) + (code & 2 ? s >> 1 : 0) + (code & 1 ? s >> 2 : 0);
  st.pcm = clamp(st.pcm + (code & 8 ? -d : d), -32768, 32767);
  st.index = clamp(st.index + [-1,-1,-1,-1,2,4,6,8][code & 7], 0, 88);
  return st.pcm;
}
// 324 bytes: predictor (big endian), step index, mode, then 640 samples, high nibble first
function decodeFrame(f) {
  const st = { pcm: (f[0] << 8 | f[1]) << 16 >> 16, index: Math.min(f[2], 88) }, out = new Float32Array(640);
  for (let i = 0; i < 640; i++) out[i] = adpcm(st, f[4 + (i >> 1)] >> (i & 1 ? 0 : 4) & 15) / 32768;
  return out;
}
function encodeFrame(st, pcm) {
  const f = new Uint8Array(324); f.set([st.pcm >> 8 & 255, st.pcm & 255, st.index, 0]);
  for (let i = 0; i < 640; i++) {
    let delta = clamp(Math.round(pcm[i] * 32767), -32768, 32767) - st.pcm, s = STEPS[st.index], code = 0;
    if (delta < 0) { code = 8; delta = -delta; }
    if (delta >= s) { delta -= s; code |= 4; }
    if (delta >= s >> 1) { delta -= s >> 1; code |= 2; }
    if (delta >= s >> 2) code |= 1;
    adpcm(st, code); f[4 + (i >> 1)] |= i & 1 ? code : code << 4;
  }
  return f;
}

let audio, mic, call = null, playAt = 0, waiter = null;
function speaker() { if (!audio || audio.state === "closed") audio = new AudioContext({ sampleRate: 32000 }); audio.resume(); return audio; }
function playSamples(samples, rate) {
  const a = speaker(), b = a.createBuffer(1, samples.length, rate), src = a.createBufferSource();
  b.copyToChannel(samples, 0); src.buffer = b; src.connect(a.destination); return src;
}
let worklet;
async function capture(onChunk) {
  const a = speaker();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const code = "registerProcessor('cap',class extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(640);this.n=0}process(i){const x=i[0][0];if(x)for(const v of x){this.b[this.n++]=v;if(this.n===640){this.port.postMessage(this.b.slice());this.n=0}}return true}})";
  worklet ||= a.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  await worklet;
  const source = a.createMediaStreamSource(stream), node = new AudioWorkletNode(a, "cap");
  source.connect(node); node.connect(a.destination);
  node.port.onmessage = e => onChunk(e.data);
  return () => { node.port.onmessage = null; source.disconnect(); node.disconnect(); stream.getTracks().forEach(t => t.stop()); };
}
async function startMic(c) {
  const state = { pcm: 0, index: 0 };
  let chain = Promise.resolve();
  const stop = await capture(pcm => {
    if (call !== c || c.state !== "active" || !c.session) return;
    const frame = encodeFrame(state, c.muted ? new Float32Array(640) : pcm), seq = ++c.seq;
    chain = chain.then(async () => {
      const data = await gcm(true, await directionKey(c, true, seq), 34, S.uid, c.peer, c.id, frame, seq, cat(c.prefix, u32(seq, 0)));
      if (call === c) send(34, 11, c.peer, c.id, seq, 0, "", data);
    }).catch(x => note(x.message));
  });
  if (call !== c) return stop();
  mic = { stop };
}
const recordings = new Map();
let upload = null;
async function sendVoice(peer, m, key, envelope, epochUsed) {
  const bytes = recordings.get(m.local), total = Math.ceil(bytes.length / 1296);
  const job = upload = { local: m.local, acked: 0, wake() {}, error: null };
  const pass = passes()[peer], chunkKey = await mixKey(pass, key);
  m.locked = !!pass; save();
  for (let next = 0; job.acked < total;) {
    while (next < total && next - job.acked < 4) {
      const index = (next | (next === total - 1 ? 0x80000000 : 0)) >>> 0;
      send(33, 8, peer, next, m.local, 0, "", await gcm(true, chunkKey, 72, S.uid, peer, m.local, bytes.slice(next * 1296, (next + 1) * 1296), index));
      next++;
    }
    await new Promise((done, fail) => {
      const t = setTimeout(() => fail(new Error("Voice upload timed out")), 15000);
      job.wake = () => { clearTimeout(t); job.error ? fail(new Error(job.error)) : done(); };
    });
    note("Sending voice " + Math.round(job.acked / total * 100) + "%");
  }
  const summary = await gcm(true, key, 8, S.uid, peer, m.local, te.encode(String(Math.ceil(bytes.length / 16200))));
  send(K.OK, 8, peer, 0, m.local, epochUsed, "", cat(envelope, summary));
  note("");
}
async function directionKey(c, sending, seq) {
  const block = Math.floor((seq & 0xffffff) / 1500), slot = sending ? "tx" : "rx";
  if (c[slot]?.block !== block) c[slot] = { block, key: await hmac(c.session, u32(0x37364150, sending ? S.uid : c.peer, sending ? c.peer : S.uid, c.id, block)) };
  return c[slot].key;
}
const helloMac = (c, from, to, point) => hmac(c.friend, cat(u32(0x37364350, from, to, c.id), point));

let ringTimer = null, ringAudio = null;
const TONES = { classic: [880, 1175, 880, 1175], chime: [523, 659, 784, 1047], pulse: [440, 440, 440, 440] };
function tone() {
  const a = speaker();
  (TONES[S.ring] || TONES.classic).forEach((hz, i) => {
    const o = a.createOscillator(), g = a.createGain();
    o.frequency.value = hz; g.gain.value = 0.5; o.connect(g); g.connect(a.destination);
    o.start(a.currentTime + i * 0.22); o.stop(a.currentTime + i * 0.22 + 0.19);
  });
  navigator.vibrate?.([600, 200, 600]);
}
function startRing() {
  if (ringTimer || ringAudio) return;
  const own = S.ring === "custom" && localStorage.getItem("pc-ring");
  if (own) { ringAudio = new Audio(own); ringAudio.loop = true; ringAudio.play().catch(() => {}); navigator.vibrate?.([600, 200, 600]); }
  else { tone(); ringTimer = setInterval(tone, 2000); }
}
function stopRing() { clearInterval(ringTimer); ringTimer = null; ringAudio?.pause(); ringAudio = null; navigator.vibrate?.(0); }
function renderCall() {
  if (call?.state === "incoming") startRing(); else if (ringTimer || ringAudio) stopRing();
  const el = id => document.getElementById(id);
  el("callbar").hidden = !call;
  if (!call) return;
  el("callinfo").textContent = (S.contacts[call.peer]?.name || "") + ": " + call.state;
  el("answer").hidden = call.state !== "incoming";
  el("calllock").textContent = passes()[call.peer] ? "🔒 Passphrase-locked call" : "🔓 Standard encryption only";
}
function endCall(tell) {
  if (!call) return;
  if (tell) send(K.OK, OP.END, call.peer, call.id);
  call = null; mic?.stop(); mic = null; playAt = 0; renderCall();
  if (document.hidden) setTimeout(() => document.dispatchEvent(new Event("visibilitychange")), 300);
}
async function answerOrStart(c, command) {
  try { await startMic(c); if (call === c) send(K.OK, command, c.peer, c.id, 0, command === 11 ? 67 : 0); }
  catch (x) { note("Microphone: " + x.message); endCall(command !== 11); }
}
function startCall() {
  if (!ready || call) return;
  call = { peer: +current, id: 0, seq: 0, state: "calling" }; renderCall(); answerOrStart(call, 11);
}
function answerCall() { if (call?.state === "incoming") { call.state = "connecting"; renderCall(); answerOrStart(call, 13); } }

async function callState(p) {
  const incoming = p.kind === 12;
  if (!call) {
    if (!incoming) return send(K.OK, OP.END, p.peer, p.id);
    call = { peer: p.peer, id: 0, seq: 0, state: "incoming" };
  }
  const c = call;
  if (c.peer !== p.peer) return;
  if (p.kind === 14) c.state = "active"; else if (p.kind === 13) c.state = "ringing";
  if (c.id !== p.id) {
    c.id = p.id; contact(p.peer, p.name, p.data);
    c.friend = await friendKey(keys, S.uid, p.peer, p.data);
    c.own = await newInboxPair();
    send(42, 11, c.peer, c.id, 0, 0, "", cat(c.own.point, await helloMac(c, S.uid, c.peer, c.own.point)));
    if (incoming) send(K.OK, 12, c.peer, c.id);
  }
  renderCall();
}
// Returns true when the packet belongs to calls or voice downloads
async function voicePacket(p) {
  if (p.kind === 33) { if (upload?.local === p.local) { upload.acked++; upload.wake(); } return true; }
  if (p.kind === K.ERROR && p.op === 8 && upload?.local === p.local) { upload.error = td.decode(p.data); upload.wake(); }
  if (p.kind >= 11 && p.kind <= 14) await callState(p);
  else if (p.kind === 15 || p.kind === 16) {
    if (p.kind === 16) note("Missed call from " + p.name);
    else if (call?.id === p.id) { note(td.decode(p.data)); endCall(false); }
  } else if (p.kind === 17) note(td.decode(p.data));
  else if (p.kind === 42) {
    const c = call;
    if (!c || p.id !== c.id || p.peer !== c.peer || !c.own) return true;
    const point = p.data.slice(0, 65);
    if (b64(await helloMac(c, c.peer, S.uid, point)) !== b64(p.data.slice(65))) { note("Call security check failed"); endCall(true); return true; }
    c.locked = !!passes()[c.peer]; c.heard = false; c.bad = 0; c.prefix ||= rand(4);
    c.session = await mixKey(passes()[c.peer], await messageKey(c.own.priv, point, c.friend, 34, Math.min(S.uid, c.peer), Math.max(S.uid, c.peer), c.id, 0));
  } else if (p.kind === 34) {
    const c = call;
    if (!c?.session || p.id !== c.id || p.peer !== c.peer) return true;
    try {
      const frame = await gcm(false, await directionKey(c, false, p.local), 34, c.peer, S.uid, c.id, p.data, p.local);
      c.heard = true;
      const a = speaker();
      if (playAt > a.currentTime + 0.4) return true;
      playAt = Math.max(playAt, a.currentTime + 0.08);
      // mode 0x57 is the device's weak-link mode: the same 640 samples cover 30 ms
      const src = playSamples(decodeFrame(frame), frame[3] === 0x57 ? 64000 / 3 : 32000);
      src.start(playAt); playAt += src.buffer.duration;
    } catch { if (!c.heard && ++c.bad === 25) note(c.locked ? "Passphrase mismatch: cannot decrypt this call" : "Cannot decrypt: the other side may have a passphrase set"); }
  } else if (p.kind === 18) { if (waiter?.mid === p.id) waiter.done(p); }
  else if (p.kind === K.ERROR && p.op === 15) waiter?.fail(new Error(td.decode(p.data)));
  else if (p.kind === K.ERROR && p.op === 12) return true;
  else if (p.kind === K.ERROR && p.op >= 11 && p.op <= 14) { note(td.decode(p.data)); endCall(false); }
  else return p.kind === K.OK && p.op >= 11 && p.op <= 14;
  return true;
}
async function playVoice(peer, m) {
  if (waiter) return note("Still loading");
  if (!ready) return note("Not connected yet");
  speaker();
  try {
    const parts = [], c = S.contacts[peer], from = m.own ? S.uid : peer, to = m.own ? peer : S.uid;
    const friend = await friendKey(keys, S.uid, peer, unb64(c.pub));
    let key, total = 1;
    for (let i = 0; i < total; i++) {
      note("Loading voice message " + (i + 1) + (i ? "/" + total : ""));
      const p = await new Promise((done, fail) => {
        const t = setTimeout(() => fail(new Error("Download timed out")), 10000);
        waiter = { mid: m.mid, done: v => { clearTimeout(t); done(v); }, fail: x => { clearTimeout(t); fail(x); } };
        send(K.OK, 15, peer, m.mid, 1, i);
      });
      if ((p.aux & 0xffff) !== i) throw new Error("Audio arrived out of order");
      total = p.aux >>> 16 & 0xfff;
      let data = p.data;
      if (!i) ({ key, rest: data } = await openEnvelope(p.aux >>> 27 & 6, p.op, from, to, p.local, friend, data));
      const index = (i | (i + 1 === total ? 0x80000000 : 0)) >>> 0;
      const open = k => gcm(false, k, p.op + 64, from, to, p.local, data, index);
      const pass = passes()[peer];
      if (!i && pass) {
        const locked = await mixKey(pass, key);
        try { parts.push(await open(locked)); key = locked; m.locked = true; continue; } catch { m.locked = false; }
      }
      parts.push(await open(key).catch(() => { throw new Error("Cannot decrypt this audio: check the secret passphrase"); }));
    }
    const bytes = cat(...parts), samples = new Float32Array(bytes.length / 324 * 640);
    for (let i = 0; i < bytes.length / 324; i++) samples.set(decodeFrame(bytes.subarray(i * 324, i * 324 + 324)), i * 640);
    playSamples(samples, 32000).start(); note(m.locked ? "" : "This voice note was not passphrase-locked"); save(); render();
  } catch (x) { note(x.message); }
  finally { waiter = null; }
}
