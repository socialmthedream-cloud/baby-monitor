/* Baby Monitor
 * One page, two roles:
 *   camera  - the phone by the crib: streams video + sound, reports the
 *             sound level, plays white noise on request
 *   parent  - your phone: live view, cry alert, white-noise remote
 * Phones find each other through a PeerJS signalling server, under an id
 * derived from the family code. Parents must prove they know the code
 * before the camera calls them. Media is WebRTC, phone to phone (DTLS-SRTP
 * encrypted); PeerJS's TURN relay is used only when a direct path fails.
 */
"use strict";

const PEER_OPTS = window.MONITOR_PEER_OPTS || { debug: 1 };
const HELLO_EVERY = 6000;
const $ = id => document.getElementById(id);
const log = (...a) => console.log("[monitor]", ...a);
const store = {
  get(k, d) { try { const v = localStorage.getItem("babymon." + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("babymon." + k, JSON.stringify(v)); } catch (e) {} }
};

/* ---------- family code -> ids ---------- */
let K = null; // {camId, proof}
const normCode = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function deriveKeys(code) {
  const n = normCode(code);
  return { camId: "bbmon-" + (await sha("cam|" + n)).slice(0, 32), proof: (await sha("auth|" + n)).slice(0, 40) };
}
function randomCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ", D = "23456789", r = new Uint32Array(8); crypto.getRandomValues(r);
  let s = ""; for (let i = 0; i < 4; i++) s += A[r[i] % A.length]; s += "-"; for (let i = 4; i < 8; i++) s += D[r[i] % D.length];
  return s;
}

/* ---------- small helpers ---------- */
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) { wakeLock = await navigator.wakeLock.request("screen"); return true; }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { log("wake lock", e && e.name); }
  return false;
}
let actx = null;
function audioCtx() {
  if (!actx) { const C = window.AudioContext || window.webkitAudioContext; actx = C ? new C() : null; }
  if (actx && actx.state !== "running") actx.resume().catch(() => {});
  return actx;
}
function show(id) { for (const s of ["home", "cam", "par"]) $(s).hidden = s !== id; scrollTo(0, 0); }
const colorProbe = document.createElement("i");
function cssColor(v) { if (!colorProbe.isConnected) { colorProbe.hidden = true; document.body.append(colorProbe); } colorProbe.style.color = `var(${v})`; return getComputedStyle(colorProbe).color; }
function bilingual(el, en, es, extra) {
  el.textContent = ""; el.append(en);
  if (extra) { el.append(document.createElement("br")); const x = document.createElement("span"); x.style.fontWeight = 600; x.textContent = extra; el.append(x); }
  if (es) { const s = document.createElement("span"); s.className = "es"; s.textContent = es; el.append(s); }
}
const iceOk = pc => !!pc && ["connected", "completed"].includes(pc.iceConnectionState);

/* =================================================================
 * CAMERA
 * ================================================================= */
const Cam = {
  peer: null, stream: null, running: false, netOk: false, idTaken: false,
  parents: new Map(), // parentPeerId -> {conn, call}
  facing: store.get("facing", "environment"), lvl: 0, noise: { on: false, kind: "pink", vol: 0.4 },
  noiseNode: null, noiseGain: null,

  async start() {
    $("camErr").hidden = true;
    const ac = audioCtx(); // unlock audio inside the tap
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
      return this.fail("This browser can't use the camera. Open the page in Safari.", "Abre la página en Safari.");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true }
      });
    } catch (e) {
      log("gum", e);
      if (e.name === "NotAllowedError") return this.fail("Camera or microphone blocked. In Settings › Safari › Camera and Microphone, choose Ask or Allow, then reload.", "Permite cámara y micrófono en Ajustes › Safari.");
      return this.fail("Couldn't start the camera (" + e.name + "). Close other camera apps and try again.", "No se pudo iniciar la cámara.");
    }
    this.running = true;
    const v = $("camVideo"); v.srcObject = this.stream; v.play().catch(() => {});
    $("camOver").hidden = true; $("camStart").hidden = true; $("camCtl").hidden = false; $("camInfo").hidden = false;
    this.stream.getTracks().forEach(t => t.addEventListener("ended", () => this.stopped()));
    this.meter(ac);
    keepAwake(true);
    this.ensurePeer();
    for (const pid of this.parents.keys()) this.callParent(pid);
    this.broadcast();
    this.status();
  },
  fail(en, es) { const e = $("camErr"); bilingual(e, en, es); e.hidden = false; },
  stopped() {
    if (!this.running) return;
    this.running = false;
    for (const e of this.parents.values()) if (e.call) { e.call.close(); e.call = null; }
    this.broadcast();
    $("camOver").hidden = false; $("camStart").hidden = false; $("camStart").textContent = "▶ Restart · Reiniciar";
    this.status();
  },
  shutdown() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stopped();
    if (this.peer) { this.peer.destroy(); this.peer = null; }
    this.parents.clear();
  },

  /* signalling */
  ensurePeer() {
    if (this.peer && !this.peer.destroyed) { if (this.peer.disconnected) this.peer.reconnect(); return; }
    const p = this.peer = new Peer(K.camId, PEER_OPTS);
    p.on("open", () => { this.netOk = true; this.idTaken = false; this.status(); });
    p.on("connection", conn => this.onConn(conn));
    p.on("disconnected", () => { this.netOk = false; this.status(); setTimeout(() => { if (!p.destroyed && p.disconnected) p.reconnect(); }, 3000); });
    p.on("error", e => {
      log("peer error", e.type);
      if (e.type === "unavailable-id") { this.idTaken = true; this.status(); p.destroy(); setTimeout(() => { if (this.peer === p) this.ensurePeer(); }, 8000); }
      else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) {
        this.netOk = false; this.status();
        setTimeout(() => { if (this.peer !== p) return; if (p.destroyed) this.ensurePeer(); else if (p.disconnected) p.reconnect(); }, 4000);
      }
    });
  },
  onConn(conn) {
    if (!conn.metadata || conn.metadata.proof !== K.proof) { log("rejected a phone with the wrong code"); setTimeout(() => conn.close(), 300); return; }
    conn.on("open", () => {
      const old = this.parents.get(conn.peer);
      if (old && old.conn !== conn) { old.conn.close(); if (old.call) old.call.close(); }
      this.parents.set(conn.peer, { conn, call: null });
      this.sendState(conn);
      if (this.running) this.callParent(conn.peer);
      this.status();
    });
    conn.on("data", m => this.onData(conn.peer, m));
    conn.on("close", () => {
      const e = this.parents.get(conn.peer);
      if (e && e.conn === conn) { if (e.call) e.call.close(); this.parents.delete(conn.peer); this.status(); }
    });
    conn.on("error", () => {});
  },
  callParent(pid) {
    const e = this.parents.get(pid);
    if (!e || !this.running || !this.peer) return;
    if (e.call) e.call.close();
    const call = this.peer.call(pid, this.stream);
    if (!call) return;
    e.call = call;
    call.on("close", () => { if (e.call === call) { e.call = null; this.status(); } });
    call.on("error", () => {});
  },
  onData(pid, m) {
    if (!m || typeof m !== "object") return;
    if (m.t === "want" && this.running) this.callParent(pid);
    else if (m.t === "noise") this.setNoise(m.noise);
  },
  sendState(conn) { try { if (conn.open) conn.send({ t: "state", cam: this.running, lvl: this.lvl, noise: this.noise }); } catch (e) {} },
  broadcast() { for (const e of this.parents.values()) this.sendState(e.conn); },

  meter(ac) {
    clearInterval(this._mi);
    let an = null, buf = null;
    if (ac) {
      const src = ac.createMediaStreamSource(this.stream); an = ac.createAnalyser(); an.fftSize = 1024; src.connect(an);
      buf = new Float32Array(an.fftSize);
    }
    this._mi = setInterval(() => {
      if (an) {
        an.getFloatTimeDomainData(buf);
        let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        const db = 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-8);
        const l = Math.max(0, Math.min(100, Math.round((db + 70) * 100 / 60)));
        this.lvl = Math.round(this.lvl * 0.4 + l * 0.6);
        $("camLvl").style.width = this.lvl + "%";
      }
      this.broadcast();
    }, 300);
  },
  async flip() {
    this.facing = this.facing === "environment" ? "user" : "environment"; store.set("facing", this.facing);
    try {
      const old = this.stream.getVideoTracks()[0]; old.stop();
      const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing, width: { ideal: 1280 }, height: { ideal: 720 } } });
      const nt = ns.getVideoTracks()[0];
      for (const e of this.parents.values()) {
        const pc = e.call && e.call.peerConnection; if (!pc) continue;
        for (const s of pc.getSenders()) if (s.track && s.track.kind === "video") await s.replaceTrack(nt);
      }
      this.stream.removeTrack(old); this.stream.addTrack(nt);
      nt.addEventListener("ended", () => this.stopped());
      $("camVideo").srcObject = this.stream;
    } catch (e) { log("flip", e); this.fail("Couldn't switch camera.", "No se pudo cambiar de cámara."); }
  },
  status() {
    let live = 0; for (const e of this.parents.values()) if (e.call && iceOk(e.call.peerConnection)) live++;
    let dot = "warn", txt = "Ready · Lista";
    if (!this.running) { dot = "bad"; txt = "Off · Apagada"; }
    else if (this.idTaken) { dot = "bad"; txt = "Code busy · Código en uso"; }
    else if (!this.netOk) { dot = "bad"; txt = "No internet · Sin internet"; }
    else if (live) { dot = "ok"; txt = "Live · En vivo"; }
    $("camDot").className = "dot " + dot; $("camState").textContent = txt;
    $("camWatchers").textContent = this.idTaken
      ? "Another camera is already on with this family code. Close it, or wait a few seconds. · Otra cámara usa este código."
      : live ? (live === 1 ? "1 phone watching · 1 teléfono mirando" : live + " phones watching · " + live + " teléfonos mirando") : "No one watching yet · Nadie mirando aún";
  },

  /* white noise, generated on the phone: no files, no network */
  setNoise(n) {
    if (!n || typeof n !== "object") return;
    const kind = ["white", "pink", "brown"].includes(n.kind) ? n.kind : "pink";
    const vol = Math.max(0, Math.min(1, Number(n.vol) || 0));
    const ac = audioCtx(); if (!ac) return;
    if (this.noiseNode && (!n.on || kind !== this.noise.kind)) { try { this.noiseNode.stop(); } catch (e) {} this.noiseNode = null; }
    if (!this.noiseGain) { this.noiseGain = ac.createGain(); this.noiseGain.connect(ac.destination); }
    this.noiseGain.gain.setTargetAtTime(vol * 0.6, ac.currentTime, 0.3);
    if (n.on && !this.noiseNode) {
      const src = ac.createBufferSource(); src.buffer = noiseBuffer(ac, kind); src.loop = true; src.connect(this.noiseGain); src.start(); this.noiseNode = src;
    }
    this.noise = { on: !!n.on, kind, vol };
    $("camNoiseTxt").hidden = !n.on; $("camNoiseTxt").textContent = "🎵 Playing " + kind + " noise · Ruido sonando";
    this.broadcast();
  }
};
function noiseBuffer(ac, kind) {
  const len = ac.sampleRate * 6, b = ac.createBuffer(1, len, ac.sampleRate), d = b.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    if (kind === "white") d[i] = w * 0.5;
    else if (kind === "pink") { b0 = .99886 * b0 + w * .0555179; b1 = .99332 * b1 + w * .0750759; b2 = .969 * b2 + w * .153852; b3 = .8665 * b3 + w * .3104856; b4 = .55 * b4 + w * .5329522; b5 = -.7616 * b5 - w * .016898; d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * .5362) * .11; b6 = w * .115926; }
    else { last = (last + .02 * w) / 1.02; d[i] = last * 3.5; }
  }
  const f = Math.floor(ac.sampleRate * 0.2); // crossfade the loop seam
  for (let i = 0; i < f; i++) { const a = i / f; d[len - f + i] = d[len - f + i] * (1 - a) + d[i] * a; }
  return b;
}

/* =================================================================
 * PARENT
 * ================================================================= */
const Par = {
  peer: null, conn: null, call: null, state: null, lastState: 0, lastTry: 0, lastWant: 0, camMissing: false, netOk: false,
  listening: false, hist: [], base: null, loudSince: 0, lastLoud: 0, alerting: false, snoozeUntil: 0,
  sens: store.get("sens", 3), noise: { on: false, kind: "pink", vol: 0.4 }, awake: false, started: false,

  start() {
    $("sens").value = this.sens; this.sensLabel();
    $("bright").value = store.get("bright", 1); this.bright();
    this.ensurePeer();
    if (!this.started) { this.started = true; setInterval(() => this.tick(), 1500); }
    this.ui(); this.noiseUi(); this.drawHist();
  },
  shutdown() {
    if (this.conn) this.conn.close(); if (this.call) this.call.close();
    if (this.peer) this.peer.destroy();
    this.peer = this.conn = this.call = this.state = null; this.alert(false);
  },
  ensurePeer() {
    if (this.peer && !this.peer.destroyed) { if (this.peer.disconnected) this.peer.reconnect(); return; }
    const p = this.peer = new Peer(PEER_OPTS);
    p.on("open", () => { this.netOk = true; this.connect(); this.ui(); });
    p.on("call", call => this.onCall(call));
    p.on("disconnected", () => { this.netOk = false; this.ui(); setTimeout(() => { if (!p.destroyed && p.disconnected) p.reconnect(); }, 3000); });
    p.on("error", e => {
      log("peer error", e.type);
      if (e.type === "peer-unavailable") { this.camMissing = true; this.ui(); }
      else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) { this.netOk = false; this.ui(); }
    });
  },
  connect() {
    if (!this.peer || !this.peer.open) return;
    this.lastTry = Date.now();
    if (this.conn) this.conn.close();
    const c = this.conn = this.peer.connect(K.camId, { metadata: { proof: K.proof }, reliable: true });
    if (!c) return;
    c.on("open", () => { this.camMissing = false; this.lastState = Date.now(); this.ui(); });
    c.on("data", m => this.onData(m));
    c.on("close", () => { if (this.conn === c) { this.conn = null; this.state = null; this.ui(); } });
    c.on("error", () => {});
  },
  onCall(call) {
    if (call.peer !== K.camId) { call.close(); return; } // only our camera may call
    if (this.call) this.call.close();
    this.call = call;
    call.answer();
    call.on("stream", s => {
      const v = $("parVideo");
      if (v.srcObject !== s) v.srcObject = s;
      v.muted = !this.listening; v.play().catch(() => {});
      this.ui();
    });
    call.on("close", () => { if (this.call === call) { this.call = null; this.ui(); } });
    call.on("error", () => {});
  },
  onData(m) {
    if (!m || m.t !== "state") return;
    this.lastState = Date.now();
    const wasOn = this.state && this.state.cam;
    this.state = { cam: !!m.cam, lvl: Number(m.lvl) || 0 };
    if (wasOn && !m.cam && this.call) { this.call.close(); this.call = null; }
    this.level(this.state.lvl);
    if (m.noise && typeof m.noise === "object") { this.noise = { on: !!m.noise.on, kind: String(m.noise.kind || "pink"), vol: Number(m.noise.vol) || 0.4 }; this.noiseUi(); }
    this.ui();
  },
  tick() {
    const now = Date.now();
    if (!this.peer || this.peer.destroyed) { this.ensurePeer(); return; }
    if (this.peer.disconnected) { this.peer.reconnect(); return; }
    if (!this.peer.open) return;
    if (this.conn && this.conn.open && now - this.lastState > 6000) { log("camera went quiet"); this.conn.close(); this.conn = null; this.state = null; }
    if (!this.conn || !this.conn.open) { if (now - this.lastTry > HELLO_EVERY) this.connect(); }
    else if (this.state && this.state.cam && !iceOk(this.call && this.call.peerConnection) && now - this.lastWant > 9000) {
      this.lastWant = now; try { this.conn.send({ t: "want" }); } catch (e) {}
    }
    this.ui();
  },
  ui() {
    const live = iceOk(this.call && this.call.peerConnection);
    let dot = "warn", txt = "Connecting · Conectando", over = null;
    if (!this.netOk) { dot = "bad"; txt = "No internet · Sin internet"; over = ["Can't reach the internet.", "Check Wi-Fi or mobile data.", "Revisa el Wi-Fi o los datos."]; }
    else if (!this.conn || !this.conn.open) {
      if (this.camMissing) { dot = "bad"; txt = "No camera · Sin cámara"; over = ["The crib camera isn't on.", "On the crib phone, open this page, pick Camera and tap Start. Same family code on both.", "Enciende la cámara en el teléfono de la cuna (mismo código)."]; }
      else over = ["Looking for the crib camera…", "", "Buscando la cámara…"];
    }
    else if (this.state && !this.state.cam) { dot = "bad"; txt = "Camera paused · Pausada"; over = ["The crib camera stopped.", "Its screen may have locked. Tap Restart on that phone.", "La cámara se detuvo. Toca Reiniciar en ese teléfono."]; }
    else if (live) { dot = "ok"; txt = "Live · En vivo"; }
    else over = ["Connecting to the crib camera…", "", "Conectando con la cámara…"];
    $("parDot").className = "dot " + dot; $("parState").textContent = txt;
    $("parOver").hidden = !over;
    if (over) bilingual($("parOverTxt"), over[0], over[2], over[1]);
    $("parFs").hidden = !live;
    $("noiseState").textContent = this.conn && this.conn.open ? (this.noise.on ? "Playing on the crib phone · Sonando en la cuna" : "") : "Needs the crib camera on · Necesita la cámara encendida";
  },
  listen() {
    audioCtx();
    this.listening = !this.listening;
    const v = $("parVideo"); v.muted = !this.listening; v.play().catch(() => {});
    $("parListen").textContent = this.listening ? "🔇 Mute · Silenciar" : "🔊 Tap to listen · Toca para escuchar";
    $("parListen").classList.toggle("on", this.listening);
  },

  /* cry alert: sound well above the room's usual level for 2+ seconds */
  level(l) {
    const now = Date.now();
    this.hist.push([now, l]); while (this.hist.length && now - this.hist[0][0] > 120000) this.hist.shift();
    $("parLvl").style.width = l + "%";
    if (this.base == null) this.base = l;
    const margin = [0, 34, 28, 22, 16, 11][this.sens] || 0;
    const loud = this.sens > 0 && l > Math.max(this.base + margin, 30);
    this.base = loud ? this.base * 0.998 + l * 0.002 : this.base * 0.97 + l * 0.03; // learns the usual level, white noise included
    $("parLvl").classList.toggle("loud", loud);
    $("parLvlTxt").textContent = loud ? "· loud · fuerte" : "";
    if (loud) { this.lastLoud = now; if (!this.loudSince) this.loudSince = now; if (now - this.loudSince > 2000 && now > this.snoozeUntil) this.alert(true); }
    else if (now - this.lastLoud > 1200) this.loudSince = 0; // short pauses between cries don't reset it
    this.drawHist();
  },
  alert(on) {
    if (on === this.alerting) return;
    this.alerting = on;
    $("alertBar").hidden = !on; $("parScreen").classList.toggle("alerting", on);
    document.title = on ? "👶 Crying · Llorando" : "Baby Monitor";
    clearInterval(this._ai);
    if (on) { this.chime(); this._ai = setInterval(() => this.chime(), 4000); if (navigator.vibrate) navigator.vibrate([300, 150, 300]); }
  },
  ack() { this.alert(false); this.snoozeUntil = Date.now() + 60000; },
  chime() {
    const ac = audioCtx(); if (!ac) return;
    const t0 = ac.currentTime;
    [880, 1175, 1568].forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = "sine"; o.frequency.value = f; o.connect(g); g.connect(ac.destination);
      g.gain.setValueAtTime(0.0001, t0 + i * 0.18); g.gain.exponentialRampToValueAtTime(0.5, t0 + i * 0.18 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.5);
      o.start(t0 + i * 0.18); o.stop(t0 + i * 0.18 + 0.55);
    });
  },
  drawHist() {
    const c = $("parHist"), r = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; if (!w) return;
    if (c.width !== w * r) { c.width = w * r; c.height = h * r; }
    const x = c.getContext("2d"); x.setTransform(r, 0, 0, r, 0, 0); x.clearRect(0, 0, w, h);
    x.fillStyle = cssColor("--accentSoft"); x.fillRect(0, 0, w, h);
    const hi = cssColor("--alert"), lo = cssColor("--accent"), now = Date.now(), bw = Math.max(2, w / 120);
    for (const [t, l] of this.hist) {
      const px = w - ((now - t) / 120000) * w, bh = Math.max(1, (l / 100) * h);
      x.fillStyle = l > 60 ? hi : lo; x.fillRect(px - bw, h - bh, bw - 0.5, bh);
    }
  },
  sensLabel() { $("sensTxt").textContent = "· " + ["off", "very low", "low", "medium", "high", "very high"][this.sens]; },
  bright() { const b = Number($("bright").value); $("parVideo").style.filter = b > 1 ? `brightness(${b}) contrast(1.1)` : ""; $("brTxt").textContent = "· " + b.toFixed(1) + "×"; },
  noiseUi() {
    for (const b of $("noiseKind").children) b.setAttribute("aria-pressed", String(b.dataset.k === this.noise.kind));
    $("vol").value = this.noise.vol; $("volTxt").textContent = "· " + Math.round(this.noise.vol * 100) + "%";
    $("noiseBtn").textContent = this.noise.on ? "⏹ Stop noise · Detener" : "▶ Play noise · Reproducir";
    $("noiseBtn").classList.toggle("on", this.noise.on);
  },
  sendNoise(patch) {
    this.noise = Object.assign({}, this.noise, patch); this.noiseUi();
    if (this.conn && this.conn.open) try { this.conn.send({ t: "noise", noise: this.noise }); } catch (e) {}
  }
};

/* =================================================================
 * Wiring
 * ================================================================= */
let role = null;
function codeOk() { return normCode($("code").value).length >= 8; }
function codeUi() {
  const ok = codeOk();
  $("codeMsg").textContent = ok ? "✓ Saved on this phone · Guardado en este teléfono" : "At least 8 letters or numbers · Mínimo 8 letras o números";
  $("linkDot").className = "dot " + (ok ? "ok" : "warn"); $("linkTxt").textContent = ok ? "Ready · Listo" : "No code";
  $("pickCam").style.opacity = $("pickParent").style.opacity = ok ? "" : ".5";
}
async function enter(r) {
  if (!codeOk()) { $("code").focus(); $("codeMsg").textContent = "Type a family code first · Primero escribe un código"; return; }
  if (typeof Peer !== "function") { alertNoLib(); return; }
  store.set("code", $("code").value.trim());
  K = await deriveKeys($("code").value);
  role = r; store.set("role", r);
  if (r === "camera") { show("cam"); Cam.status(); }
  else { show("par"); Par.start(); }
}
function alertNoLib() { $("codeMsg").textContent = "Couldn't load the connection library. Check the internet and reload. · Recarga la página."; }

$("code").value = store.get("code", "");
$("code").addEventListener("input", () => { codeUi(); if (codeOk()) store.set("code", $("code").value.trim()); });
$("genCode").onclick = () => { $("code").value = randomCode(); codeUi(); store.set("code", $("code").value); };
$("pickCam").onclick = () => enter("camera");
$("pickParent").onclick = () => enter("parent");
document.querySelectorAll("[data-home]").forEach(b => b.onclick = () => {
  if (role === "camera") Cam.shutdown(); else if (role === "parent") Par.shutdown();
  role = null; store.set("role", null); keepAwake(false); show("home");
});

$("camStart").onclick = () => Cam.start();
$("camFlip").onclick = () => Cam.flip();
$("camDark").onclick = () => { $("blackout").hidden = false; };
$("blackout").onclick = () => { $("blackout").hidden = true; };

$("parListen").onclick = () => Par.listen();
$("parFs").onclick = () => { const v = $("parVideo"); const f = v.requestFullscreen || v.webkitEnterFullscreen; if (f) f.call(v); };
$("alertOk").onclick = () => Par.ack();
$("sens").oninput = e => { Par.sens = Number(e.target.value); store.set("sens", Par.sens); Par.sensLabel(); if (!Par.sens) Par.alert(false); audioCtx(); };
$("bright").oninput = e => { store.set("bright", Number(e.target.value)); Par.bright(); };
$("parWake").onclick = async () => {
  Par.awake = !Par.awake;
  const ok = await keepAwake(Par.awake);
  if (Par.awake && !ok) { Par.awake = false; $("parWake").textContent = "Set Auto-Lock to Never in Settings · Ajustes › Bloqueo automático"; return; }
  $("parWake").classList.toggle("on", Par.awake);
  $("parWake").textContent = Par.awake ? "☀️ Screen stays on · Encendida" : "☀️ Keep my screen on · Pantalla encendida";
};
$("noiseKind").onclick = e => { const b = e.target.closest("button"); if (b) Par.sendNoise({ kind: b.dataset.k }); };
$("vol").oninput = e => { Par.noise.vol = Number(e.target.value); Par.noiseUi(); clearTimeout(Par._vt); Par._vt = setTimeout(() => Par.sendNoise({}), 250); };
$("noiseBtn").onclick = () => Par.sendNoise({ on: !Par.noise.on });

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (role === "camera") {
    Cam.ensurePeer();
    if (Cam.running && Cam.stream.getTracks().some(t => t.readyState === "ended")) Cam.stopped();
    if (Cam.running) keepAwake(true); else if (Cam.stream) Cam.start();
    Cam.status();
  }
  if (role === "parent") { audioCtx(); if (Par.awake) keepAwake(true); Par.lastTry = 0; Par.lastWant = 0; Par.tick(); }
});
addEventListener("resize", () => Par.drawHist());
setInterval(() => { if (role === "camera") Cam.status(); }, 1500);

codeUi();
const savedRole = store.get("role", null);
if (savedRole && codeOk()) enter(savedRole);
