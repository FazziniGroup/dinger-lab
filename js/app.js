// Dinger Lab — main app: players, game loop, stadium renderer, scoring.
"use strict";

/* ----------------------------- State ----------------------------- */
const LS_PROFILES = "dinger_profiles_v1";
const LS_LAST = "dinger_last_player";

const state = {
  profiles: [],
  playerId: null,
  parkKey: "truist",
  detectMode: "fusion",   // 'sound' | 'vision' | 'fusion'
  sensor: null,           // audio (SwingSensor)
  vision: null,           // camera (VisionSensor)
  sensorOn: false,
  mode: "frame",          // 'frame' | 'flight' | 'result'
  session: null,          // { swings:[], count, maxDist, hr, bestEV }
  lastLevel: 0,
  lastPath: null,
  anim: null,
};

/* ----------------------- Player profiles ------------------------- */
function loadProfiles() {
  try { state.profiles = JSON.parse(localStorage.getItem(LS_PROFILES)) || []; }
  catch { state.profiles = []; }
}
function saveProfiles() {
  localStorage.setItem(LS_PROFILES, JSON.stringify(state.profiles));
}
function uid() { return "p" + Math.random().toString(36).slice(2, 9); }

function defaultEVForAge(age) {
  const table = { 6:30,7:34,8:40,9:45,10:50,11:55,12:60,13:66,14:72,15:78,16:84,17:88 };
  if (age >= 18) return 95;
  if (age <= 6) return 30;
  return table[age] || 55;
}
function currentPlayer() {
  return state.profiles.find(p => p.id === state.playerId) || null;
}

/* --------------------------- Math utils -------------------------- */
function gaussian(mean, sd) {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const g = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return mean + g * sd;
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/* ---------------- Turn a swing into a batted ball ----------------- */
// opts: { peak: 0..1 from mic } and/or { vision: kinematics from VisionSensor }
function computeHit(player, park, opts) {
  const peak = opts.peak ?? null;
  const vision = opts.vision ?? null;
  const maxEV = player.maxEV;
  let quality, exitVelo, launchAngle;

  if (vision) {
    // VISION / FUSION: distance is driven by MEASURED swing speed + contact,
    // and launch angle follows the MEASURED attack angle (chop -> grounders,
    // uppercut -> bombs). A heard crack (fusion) sharpens the contact grade.
    const effort = clamp(vision.speedNorm, 0, 1);
    let contactQ = clamp(vision.quality, 0.4, 1);
    if (peak != null) {
      const soundQ = clamp(0.5 + (peak - 0.18) / 0.82 * 0.5, 0.45, 1);
      contactQ = clamp(contactQ * 0.6 + soundQ * 0.4, 0.4, 1);
    }
    const swingScore = clamp(0.55 * effort + 0.45 * contactQ, 0, 1);
    exitVelo = clamp(maxEV * (0.4 + 0.6 * swingScore) * (0.98 + Math.random() * 0.04), 15, maxEV * 1.05);
    quality = contactQ;
    launchAngle = clamp(vision.attackAngleDeg * 0.9 + gaussian(6, 4), -22, 52);
  } else {
    // SOUND ONLY: loudness of the crack maps to contact quality.
    quality = clamp(0.5 + (peak - 0.18) / (1.0 - 0.18) * 0.5, 0.45, 1.0);
    exitVelo = clamp(maxEV * quality * (0.97 + Math.random() * 0.06), 18, maxEV * 1.02);
    const laMean = 10 + quality * 16;
    const laSd = 16 * (1 - quality) + 6;
    launchAngle = clamp(gaussian(laMean, laSd), -22, 55);
  }

  // Spray: hitters tend to pull. R bats pull to LF (negative), L bats to RF (+).
  const pull = player.bats === "L" ? 9 : -9;
  const spray = clamp(gaussian(pull * 0.5, 20), -48, 48);

  const hit = simulateHit({
    exitVeloMph: exitVelo,
    launchAngleDeg: launchAngle,
    sprayAngleDeg: spray,
    airDensityFactor: park.airDensityFactor || 1,
  });
  hit.quality = quality;
  hit.grade = gradeContact(exitVelo, maxEV);
  hit.result = classifyResult(hit, park);
  if (vision) {
    hit.vision = { batSpeedMph: Math.round(exitVelo * 0.78), attackAngleDeg: Math.round(vision.attackAngleDeg) };
  }
  return hit;
}

function classifyResult(hit, park) {
  if (Math.abs(hit.sprayAngleDeg) > 46) {
    return { label: "FOUL BALL", cls: "foul", points: 0, hr: false };
  }
  const fence = fenceAt(park, hit.sprayAngleDeg);
  // height of ball as it crosses the fence distance
  let heightAtWall = null;
  for (let i = 1; i < hit.traj.length; i++) {
    if (hit.traj[i].d >= fence.dist) {
      const a = hit.traj[i - 1], b = hit.traj[i];
      const t = (fence.dist - a.d) / (b.d - a.d || 1);
      heightAtWall = a.h + t * (b.h - a.h);
      break;
    }
  }
  if (heightAtWall === null) {
    // didn't reach the wall
    if (hit.launchAngleDeg < 8) return { label: "GROUND BALL", cls: "inplay", points: Math.round(hit.carryFt), hr: false };
    if (hit.carryFt < 90) return { label: "POP UP", cls: "inplay", points: Math.round(hit.carryFt * 0.5), hr: false };
    return { label: "IN PLAY", cls: "inplay", points: Math.round(hit.carryFt), hr: false };
  }
  if (heightAtWall > fence.height) {
    const bonus = heightAtWall - fence.height;
    return { label: "HOME RUN! 💣", cls: "hr", points: Math.round(hit.carryFt) + 100, hr: true, clearedBy: bonus };
  }
  return { label: "OFF THE WALL", cls: "wall", points: Math.round(hit.carryFt), hr: false };
}

/* --------------------------- Session ----------------------------- */
function newSession() {
  state.session = { swings: [], maxDist: 0, hr: 0, bestEV: 0, totalPoints: 0 };
  renderStats();
}
function recordSwing(hit) {
  const s = state.session;
  s.swings.push(hit);
  s.maxDist = Math.max(s.maxDist, Math.round(hit.carryFt));
  s.bestEV = Math.max(s.bestEV, Math.round(hit.exitVeloMph));
  if (hit.result.hr) s.hr++;
  s.totalPoints += hit.result.points;
  // persist best to the player's record
  const p = currentPlayer();
  if (p) {
    p.bestDist = Math.max(p.bestDist || 0, Math.round(hit.carryFt));
    p.bestEV = Math.max(p.bestEV || 0, Math.round(hit.exitVeloMph));
    p.career = p.career || { swings: 0, hr: 0 };
    p.career.swings++;
    if (hit.result.hr) p.career.hr++;
    saveProfiles();
  }
  renderStats();
}

/* ========================== RENDERER ============================= */
class Stadium {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.resize();
    window.addEventListener("resize", () => this.resize());
  }
  resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = r.width * dpr;
    this.canvas.height = r.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.W = r.width; this.H = r.height;
    this.focal = this.W * 0.95;
    this.horizon = this.H * 0.52;
    // camera behind the plate, slightly elevated
    this.cam = { x: -16, y: 10, z: 0 };
  }
  project(p) {
    const dx = p.x - this.cam.x;
    if (dx <= 0.5) return null;
    const sx = this.W / 2 + this.focal * (p.z - this.cam.z) / dx;
    const sy = this.horizon - this.focal * (p.y - this.cam.y) / dx;
    const scale = this.focal / dx;
    return { x: sx, y: sy, scale, dx };
  }

  drawFrameHUD(level, path, mode) {
    const { ctx, W, H } = this;
    ctx.clearRect(0, 0, W, H);
    // reticle on the tee zone
    ctx.strokeStyle = "rgba(255,255,255,0.5)";
    ctx.lineWidth = 2;
    const cx = W / 2, cy = H * 0.72, r = Math.min(W, H) * 0.12;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r - 10, cy); ctx.lineTo(cx - r + 10, cy);
    ctx.moveTo(cx + r - 10, cy); ctx.lineTo(cx + r + 10, cy);
    ctx.moveTo(cx, cy - r - 10); ctx.lineTo(cx, cy - r + 10);
    ctx.moveTo(cx, cy + r - 10); ctx.lineTo(cx, cy + r + 10); ctx.stroke();

    // Vision overlay: draw the tracked swing path (what the "AI" is seeing)
    if (path && path.buf && path.buf.length > 1) {
      const sx = W / path.cw, sy = H / path.ch;
      ctx.save();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(0,255,180,0.85)";
      ctx.shadowColor = "rgba(0,255,180,0.9)";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      path.buf.forEach((p, i) => {
        const X = p.x * sx, Y = p.y * sy;
        i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y);
      });
      ctx.stroke();
      const last = path.buf[path.buf.length - 1];
      ctx.fillStyle = "#00ffb4";
      ctx.beginPath(); ctx.arc(last.x * sx, last.y * sy, 6, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // VU meter (sound / fusion only)
    if (mode === "sound" || mode === "fusion") {
      const mw = W * 0.6, mh = 10, mx = (W - mw) / 2, my = H - 40;
      ctx.fillStyle = "rgba(0,0,0,0.35)"; ctx.fillRect(mx, my, mw, mh);
      ctx.fillStyle = level > 0.6 ? "#ff5252" : level > 0.3 ? "#ffd54f" : "#4caf50";
      ctx.fillRect(mx, my, mw * Math.min(1, level), mh);
    }
  }

  drawStadium(park) {
    const { ctx, W, H, horizon } = this;
    // sky
    const sky = ctx.createLinearGradient(0, 0, 0, horizon);
    sky.addColorStop(0, park.sky[0]); sky.addColorStop(1, park.sky[1]);
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, horizon);
    // grass fills everything below horizon
    ctx.fillStyle = park.grass; ctx.fillRect(0, horizon, W, H - horizon);

    // foul territory shading + infield dirt (near home)
    this._drawDirt(park);
    this._drawFoulLines(park);
    this._drawWall(park);
    this._drawDistanceMarkers(park);
  }

  _drawDirt(park) {
    const { ctx } = this;
    // a dirt circle around home plate projected
    ctx.fillStyle = park.dirt;
    const pts = [];
    for (let a = -90; a <= 90; a += 10) {
      const rad = a * Math.PI / 180;
      pts.push({ x: 13 * Math.cos(rad), z: 13 * Math.sin(rad), y: 0 });
    }
    ctx.beginPath();
    let started = false;
    for (const p of pts) {
      const s = this.project(p); if (!s) continue;
      if (!started) { ctx.moveTo(s.x, s.y); started = true; } else ctx.lineTo(s.x, s.y);
    }
    const home = this.project({ x: 0, y: 0, z: 0 });
    if (home) ctx.lineTo(home.x, home.y);
    ctx.closePath(); ctx.fill();
  }

  _drawFoulLines(park) {
    const { ctx } = this;
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.lineWidth = 3;
    for (const sign of [-1, 1]) {
      const f = fenceAt(park, sign * 45);
      const rad = sign * 45 * Math.PI / 180;
      const home = this.project({ x: 0, y: 0, z: 0 });
      const pole = this.project({ x: f.dist * Math.cos(rad), z: f.dist * Math.sin(rad), y: 0 });
      if (home && pole) { ctx.beginPath(); ctx.moveTo(home.x, home.y); ctx.lineTo(pole.x, pole.y); ctx.stroke(); }
    }
  }

  _drawWall(park) {
    const { ctx } = this;
    const base = [], top = [];
    for (let a = -45; a <= 45; a += 2) {
      const f = fenceAt(park, a);
      const rad = a * Math.PI / 180;
      const x = f.dist * Math.cos(rad), z = f.dist * Math.sin(rad);
      const b = this.project({ x, z, y: 0 });
      const t = this.project({ x, z, y: f.height });
      if (b && t) { base.push(b); top.push(t); }
    }
    if (!base.length) return;
    ctx.beginPath();
    ctx.moveTo(base[0].x, base[0].y);
    for (const p of base) ctx.lineTo(p.x, p.y);
    for (let i = top.length - 1; i >= 0; i--) ctx.lineTo(top[i].x, top[i].y);
    ctx.closePath();
    ctx.fillStyle = park.wall; ctx.fill();
    ctx.strokeStyle = "rgba(255,255,0,0.8)"; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(top[0].x, top[0].y);
    for (const p of top) ctx.lineTo(p.x, p.y);
    ctx.stroke(); // yellow home-run line on top of the wall
  }

  _drawDistanceMarkers(park) {
    const { ctx } = this;
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.font = "bold 12px system-ui, sans-serif";
    ctx.textAlign = "center";
    for (const a of [-45, 0, 45]) {
      const f = fenceAt(park, a);
      const rad = a * Math.PI / 180;
      const s = this.project({ x: f.dist * Math.cos(rad), z: f.dist * Math.sin(rad), y: f.height + 6 });
      if (s) ctx.fillText(Math.round(f.dist) + "'", s.x, s.y);
    }
  }

  drawBall(park, worldPt, trail) {
    this.drawStadium(park);
    const { ctx } = this;
    // trail
    ctx.strokeStyle = "rgba(255,255,255,0.5)"; ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    for (const w of trail) {
      const s = this.project(w); if (!s) continue;
      if (!started) { ctx.moveTo(s.x, s.y); started = true; } else ctx.lineTo(s.x, s.y);
    }
    ctx.stroke();
    // shadow
    const sh = this.project({ x: worldPt.x, z: worldPt.z, y: 0 });
    if (sh) {
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.beginPath(); ctx.ellipse(sh.x, sh.y, Math.max(2, sh.scale * 0.6), Math.max(1, sh.scale * 0.25), 0, 0, Math.PI * 2); ctx.fill();
    }
    // ball
    const s = this.project(worldPt);
    if (s) {
      const r = clamp(s.scale * 0.6, 2, 16);
      ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#d32f2f"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(s.x, s.y, r, -0.5, 1.2); ctx.stroke();
    }
  }
}

/* --------------------- Flight animation -------------------------- */
function playFlight(hit) {
  state.mode = "flight";
  const park = BALLPARKS[state.parkKey];
  const world = toWorldPoints(hit);
  const total = hit.hangTime;
  const speed = 0.75; // slight slow-mo for drama
  let start = null;
  const trail = [];

  function sampleAt(tt) {
    for (let i = 1; i < world.length; i++) {
      if (world[i].t >= tt) {
        const a = world[i - 1], b = world[i];
        const f = (tt - a.t) / (b.t - a.t || 1);
        return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y), z: a.z + f * (b.z - a.z), t: tt };
      }
    }
    return world[world.length - 1];
  }

  function step(ts) {
    if (start === null) start = ts;
    const elapsed = (ts - start) / 1000 * speed;
    const tt = Math.min(elapsed, total);
    const w = sampleAt(tt);
    trail.push(w);
    stadium.drawBall(park, w, trail);
    if (tt < total) {
      state.anim = requestAnimationFrame(step);
    } else {
      finishFlight(hit);
    }
  }
  state.anim = requestAnimationFrame(step);
}

function finishFlight(hit) {
  state.mode = "result";
  recordSwing(hit);
  if (hit.result.hr) { fireworks(); playDing(true); } else { playDing(false); }
  showResult(hit);
  // hold on the landing for a moment, then return to live framing
  setTimeout(() => {
    state.mode = "frame";
    hideResult();
    rearmSensors();
  }, 3200);
}

/* ------------------------- Sound FX ------------------------------ */
let fxCtx = null;
function playDing(homer) {
  try {
    fxCtx = fxCtx || new (window.AudioContext || window.webkitAudioContext)();
    const now = fxCtx.currentTime;
    const notes = homer ? [523, 659, 784, 1046] : [440, 554];
    notes.forEach((f, i) => {
      const o = fxCtx.createOscillator(), g = fxCtx.createGain();
      o.type = "triangle"; o.frequency.value = f;
      o.connect(g); g.connect(fxCtx.destination);
      const t0 = now + i * 0.08;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.3, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.4);
      o.start(t0); o.stop(t0 + 0.45);
    });
  } catch {}
}

/* ------------------------- Confetti ----------------------------- */
function fireworks() {
  const layer = document.getElementById("confetti");
  layer.innerHTML = "";
  const colors = ["#ffcc00", "#ff5252", "#4caf50", "#42a5f5", "#ffffff", "#ce93d8"];
  for (let i = 0; i < 80; i++) {
    const d = document.createElement("div");
    d.className = "confetti-bit";
    d.style.left = (40 + Math.random() * 20) + "%";
    d.style.background = colors[i % colors.length];
    d.style.setProperty("--dx", (Math.random() * 2 - 1) * 60 + "vw");
    d.style.setProperty("--dy", (60 + Math.random() * 40) + "vh");
    d.style.animationDelay = Math.random() * 0.2 + "s";
    layer.appendChild(d);
  }
  setTimeout(() => (layer.innerHTML = ""), 2500);
}

/* =========================== UI ================================= */
const $ = sel => document.querySelector(sel);
const stadiumCanvas = () => document.getElementById("stadium");
let stadium = null;

function renderStats() {
  const s = state.session; if (!s) return;
  $("#statSwings").textContent = s.swings.length;
  $("#statMaxDist").textContent = s.maxDist + "'";
  $("#statBestEV").textContent = s.bestEV + " mph";
  $("#statHR").textContent = s.hr;
  $("#statPoints").textContent = s.totalPoints;
}

function showResult(hit) {
  const r = hit.result;
  const card = $("#resultCard");
  card.className = "result-card show " + r.cls;
  $("#resLabel").textContent = r.label;
  $("#resDist").textContent = Math.round(hit.carryFt) + " ft";
  $("#resEV").textContent = Math.round(hit.exitVeloMph) + " mph";
  $("#resLA").textContent = Math.round(hit.launchAngleDeg) + "°";
  $("#resGrade").textContent = hit.grade.label;
  $("#resGrade").className = "grade " + hit.grade.cls;
  // vision-measured metrics (only when the camera analyzed the swing)
  const row2 = $("#resRow2");
  if (hit.vision) {
    row2.style.display = "flex";
    $("#resBat").textContent = hit.vision.batSpeedMph + " mph";
    $("#resAttack").textContent = hit.vision.attackAngleDeg + "°";
  } else {
    row2.style.display = "none";
  }
}
function hideResult() { $("#resultCard").className = "result-card"; }

/* --------------------- Player list UI --------------------------- */
function renderPlayerList() {
  const wrap = $("#playerList");
  wrap.innerHTML = "";
  if (!state.profiles.length) {
    wrap.innerHTML = '<p class="empty">No players yet — add your first slugger below. ⚾️</p>';
  }
  state.profiles.forEach(p => {
    const el = document.createElement("div");
    el.className = "player-chip" + (p.id === state.playerId ? " active" : "");
    el.innerHTML = `<span class="pname">${escapeHtml(p.name)}</span>
      <span class="pmeta">${p.age}y · ${p.bats}HH · ${p.maxEV}mph ceiling</span>
      <span class="pbest">${p.bestDist ? "🏆 " + p.bestDist + "' best" : ""}</span>`;
    el.onclick = () => { state.playerId = p.id; localStorage.setItem(LS_LAST, p.id); renderPlayerList(); };
    const del = document.createElement("button");
    del.className = "del"; del.textContent = "✕";
    del.onclick = (e) => { e.stopPropagation(); deletePlayer(p.id); };
    el.appendChild(del);
    wrap.appendChild(el);
  });
}
function deletePlayer(id) {
  state.profiles = state.profiles.filter(p => p.id !== id);
  if (state.playerId === id) state.playerId = state.profiles[0]?.id || null;
  saveProfiles(); renderPlayerList();
}
function escapeHtml(s) { return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

const DETECT_MODES = [
  { key: "fusion", emoji: "⚡", name: "See + Hear — RECOMMENDED", desc: "Only counts a hit when the camera sees a real swing AND the mic hears the crack. Rejects bumps & background motion." },
  { key: "sound", emoji: "🔊", name: "Sound only", desc: "Listens for the crack of the bat — simplest, works in any light." },
  { key: "vision", emoji: "👁️", name: "Vision only (experimental)", desc: "Camera-triggered. Can false-trigger on movement — best for seeing the swing-tracking in action." },
];
function renderModeList() {
  const wrap = $("#modeList");
  wrap.innerHTML = "";
  DETECT_MODES.forEach(m => {
    const el = document.createElement("button");
    el.className = "park-chip mode-chip" + (m.key === state.detectMode ? " active" : "");
    el.innerHTML = `<span class="pemoji">${m.emoji}</span><span class="mode-text"><b>${m.name}</b><small>${m.desc}</small></span>`;
    el.onclick = () => { state.detectMode = m.key; localStorage.setItem("dinger_mode", m.key); renderModeList(); };
    wrap.appendChild(el);
  });
}

function renderParkList() {
  const wrap = $("#parkList");
  wrap.innerHTML = "";
  Object.entries(BALLPARKS).forEach(([key, park]) => {
    const el = document.createElement("button");
    el.className = "park-chip" + (key === state.parkKey ? " active" : "");
    el.innerHTML = `<span class="pemoji">${park.emoji}</span><span>${park.name}</span>`;
    el.onclick = () => { state.parkKey = key; renderParkList(); };
    wrap.appendChild(el);
  });
}

/* ------------------------- Navigation --------------------------- */
function showScreen(id) {
  document.querySelectorAll(".screen").forEach(s => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
}

function statusText(mode) {
  return mode === "vision" ? "👁️ AI watching your swing…"
    : mode === "fusion" ? "⚡ Seeing + hearing your swing…"
    : "🎤 Listening for the crack…";
}

function renderFrameHUD() {
  if (stadium) stadium.drawFrameHUD(state.lastLevel, state.lastPath, state.detectMode);
}

async function startGame() {
  const player = currentPlayer();
  if (!player) { alert("Pick or add a player first!"); return; }
  showScreen("gameScreen");
  $("#gamePlayerName").textContent = player.name;
  $("#gameParkName").textContent = BALLPARKS[state.parkKey].name;
  if (!stadium) stadium = new Stadium(stadiumCanvas());
  stadium.resize();
  newSession();
  state.mode = "frame";
  state.lastPath = null; state.lastLevel = 0;

  const mode = state.detectMode;
  const useSound = (mode === "sound" || mode === "fusion");
  const useVision = (mode === "vision" || mode === "fusion");

  // One getUserMedia (SwingSensor) provides both the camera feed and the mic.
  state.sensor = new SwingSensor();
  state.sensor.onContact = (peak) => onCrack(peak);
  state.sensor.onLevel = (lvl) => {
    state.lastLevel = lvl;
    if (state.mode === "frame" && !state.vision) renderFrameHUD();
  };
  try {
    await state.sensor.start(document.getElementById("cam"));
    state.sensorOn = true;
    if (useSound) state.sensor.arm(); else state.sensor.disarm();

    if (useVision) {
      state.vision = new VisionSensor(document.getElementById("cam"));
      state.vision.onPath = (buf, cw, ch) => {
        state.lastPath = { buf, cw, ch };
        if (state.mode === "frame") renderFrameHUD();
      };
      // readiness gate: don't accept a swing until the scene has settled
      state.vision.onReady = (ready) => {
        if (state.mode === "frame" && !_statusTimer) {
          $("#sensorStatus").textContent = ready ? statusText(mode) : "🧍 Get set — hold still…";
        }
      };
      // In fusion the MIC triggers and vision must confirm (snapshotIfSwing);
      // in vision-only, vision triggers itself once ready.
      state.vision.onSwing = (k) => onVisionSwing(k);
      state.vision.start();
      if (mode === "vision") state.vision.arm(); else state.vision.disarm();
    }
    $("#sensorStatus").textContent = useVision ? "🧍 Get set — hold still…" : statusText(mode);
  } catch (e) {
    state.sensorOn = false;
    $("#sensorStatus").textContent = "📷 Camera/mic off — use the SWING button";
    renderFrameHUD();
  }
}

function rearmSensors() {
  if (!state.sensorOn) return;
  const mode = state.detectMode;
  if (mode === "sound" || mode === "fusion") state.sensor && state.sensor.arm();
  if (state.vision) { if (mode === "vision") state.vision.arm(); else state.vision.disarm(); }
}

function onCrack(peak) {
  if (state.mode !== "frame") return;
  const player = currentPlayer();
  const park = BALLPARKS[state.parkKey];

  if (state.detectMode === "fusion") {
    // Require BOTH: the mic heard a crack AND the camera just saw a real swing.
    const vision = state.vision ? state.vision.snapshotIfSwing() : null;
    if (!vision) {
      // noise without a matching swing → ignore it and keep listening
      flashStatus("👀 heard a sound, but no swing — ignored");
      if (state.sensor) state.sensor.arm();
      return;
    }
    playFlight(computeHit(player, park, { peak, vision }));
    return;
  }
  // sound-only
  playFlight(computeHit(player, park, { peak }));
}

let _statusTimer = null;
function flashStatus(msg) {
  const el = $("#sensorStatus");
  el.textContent = msg;
  if (_statusTimer) clearTimeout(_statusTimer);
  _statusTimer = setTimeout(() => {
    if (state.mode === "frame") el.textContent = sensorReadyText();
  }, 1600);
}
function sensorReadyText() {
  if (state.vision && !state.vision.ready) return "🧍 Get set — hold still…";
  return statusText(state.detectMode);
}

function onVisionSwing(k) {
  if (state.mode !== "frame") return;
  const player = currentPlayer();
  const park = BALLPARKS[state.parkKey];
  playFlight(computeHit(player, park, { vision: k }));
}

function manualSwing() {
  if (state.mode !== "frame") return;
  if (state.sensor) state.sensor.disarm();
  if (state.vision) state.vision.disarm();
  // predictable test hit: decent-ish contact
  const peak = 0.3 + Math.random() * 0.65;
  playFlight(computeHit(currentPlayer(), BALLPARKS[state.parkKey], { peak }));
}

function endGame() {
  if (state.anim) cancelAnimationFrame(state.anim);
  if (state.sensor) state.sensor.stop();
  if (state.vision) state.vision.stop();
  state.sensor = null; state.vision = null;
  state.sensorOn = false;
  showScreen("setupScreen");
  renderPlayerList();
}

/* ----------------------- Add-player form ------------------------ */
function wireForm() {
  const ageInput = $("#fAge");
  const evInput = $("#fEV");
  ageInput.addEventListener("input", () => {
    if (!evInput.dataset.touched) evInput.value = defaultEVForAge(parseInt(ageInput.value) || 10);
  });
  evInput.addEventListener("input", () => { evInput.dataset.touched = "1"; });

  $("#addPlayerBtn").addEventListener("click", () => {
    const name = $("#fName").value.trim();
    if (!name) { $("#fName").focus(); return; }
    const age = clamp(parseInt($("#fAge").value) || 10, 4, 60);
    const bats = $("#fBats").value;
    const maxEV = clamp(parseInt($("#fEV").value) || defaultEVForAge(age), 20, 130);
    const p = { id: uid(), name, age, bats, maxEV, bestDist: 0, bestEV: 0, career: { swings: 0, hr: 0 } };
    state.profiles.push(p);
    state.playerId = p.id;
    localStorage.setItem(LS_LAST, p.id);
    saveProfiles();
    $("#fName").value = ""; evInput.dataset.touched = "";
    renderPlayerList();
  });
}

/* ---------------------------- Boot ------------------------------ */
function boot() {
  loadProfiles();
  state.playerId = localStorage.getItem(LS_LAST) || state.profiles[0]?.id || null;
  state.detectMode = localStorage.getItem("dinger_mode") || "fusion";
  if (!DETECT_MODES.some(m => m.key === state.detectMode)) state.detectMode = "fusion";
  renderPlayerList();
  renderModeList();
  renderParkList();
  wireForm();
  $("#fEV").value = defaultEVForAge(parseInt($("#fAge").value) || 10);

  $("#playBtn").addEventListener("click", startGame);
  $("#backBtn").addEventListener("click", endGame);
  $("#swingBtn").addEventListener("click", manualSwing);
}
document.addEventListener("DOMContentLoaded", boot);
