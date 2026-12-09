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

  // The stadium is static per park+size, so render it once to an offscreen
  // canvas and just blit it every frame — cheap, and lets us pile on detail.
  drawStadium(park) {
    const { ctx, W, H } = this;
    ctx.drawImage(this._bg(park), 0, 0, W, H);
  }

  _bg(park) {
    const key = park.name + "|" + Math.round(this.W) + "x" + Math.round(this.H);
    if (this._bgKey === key && this._bgCanvas) return this._bgCanvas;
    const dpr = window.devicePixelRatio || 1;
    const c = this._bgCanvas || document.createElement("canvas");
    c.width = this.W * dpr; c.height = this.H * dpr;
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, this.W, this.H);
    this._renderScene(g, park);
    this._bgCanvas = c; this._bgKey = key;
    return c;
  }

  _renderScene(g, park) {
    const { W, H, horizon } = this;
    // --- sky ---
    const sky = g.createLinearGradient(0, 0, 0, horizon + 4);
    sky.addColorStop(0, park.sky[0]);
    sky.addColorStop(1, park.sky[1]);
    g.fillStyle = sky; g.fillRect(0, 0, W, horizon + 4);
    this._drawSun(g);
    this._drawClouds(g);
    this._drawStands(g, park);
    // --- grass base (this is the foul-territory tone) ---
    const grass = g.createLinearGradient(0, horizon, 0, H);
    grass.addColorStop(0, this._shade(park.grass, -16));
    grass.addColorStop(1, this._shade(park.grass, 8));
    g.fillStyle = grass; g.fillRect(0, horizon, W, H - horizon);
    // --- fair field + markings ---
    this._drawStripes(g, park);
    this._drawWarningTrack(g, park);
    this._drawInfield(g, park);
    this._drawFoulLines(g, park);
    this._drawWall(g, park);
    this._drawFoulPoles(g, park);
    this._drawDistanceMarkers(g, park);
  }

  /* ---------- color + geometry helpers ---------- */
  _shade(hex, pct) {
    const h = hex.replace("#", "");
    const full = h.length === 3 ? h.split("").map(c => c + c).join("") : h;
    const num = parseInt(full, 16);
    let r = (num >> 16) & 255, gr = (num >> 8) & 255, b = num & 255;
    const t = pct < 0 ? 0 : 255, p = Math.abs(pct) / 100;
    r = Math.round((t - r) * p) + r;
    gr = Math.round((t - gr) * p) + gr;
    b = Math.round((t - b) * p) + b;
    return `rgb(${r},${gr},${b})`;
  }
  _rnd(i) { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
  _roundRect(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  _world(dist, aDeg, y = 0) {
    const r = aDeg * Math.PI / 180;
    return { x: dist * Math.cos(r), z: dist * Math.sin(r), y };
  }
  _poly(g, pts, close = true) {
    let started = false;
    for (const p of pts) {
      const s = this.project(p); if (!s) continue;
      if (!started) { g.moveTo(s.x, s.y); started = true; } else g.lineTo(s.x, s.y);
    }
    if (close && started) g.closePath();
    return started;
  }

  /* ---------- sky dressing ---------- */
  _drawSun(g) {
    const { W, horizon } = this;
    const sx = W * 0.8, sy = horizon * 0.34, rad = Math.min(this.W, this.H) * 0.3;
    const rg = g.createRadialGradient(sx, sy, 0, sx, sy, rad);
    rg.addColorStop(0, "rgba(255,252,230,0.95)");
    rg.addColorStop(0.3, "rgba(255,246,205,0.4)");
    rg.addColorStop(1, "rgba(255,246,205,0)");
    g.fillStyle = rg; g.fillRect(0, 0, W, horizon + 4);
  }
  _drawClouds(g) {
    const { W, horizon } = this;
    const puff = (cx, cy, s) => {
      g.save(); g.fillStyle = "rgba(255,255,255,0.9)";
      [[0,0,1],[0.95,0.12,0.78],[-0.95,0.12,0.72],[0.45,-0.32,0.68],[-0.4,-0.26,0.6]]
        .forEach(([dx,dy,r]) => { g.beginPath(); g.ellipse(cx+dx*s, cy+dy*s, r*s, r*s*0.62, 0, 0, Math.PI*2); g.fill(); });
      g.restore();
    };
    puff(W*0.22, horizon*0.3, W*0.055);
    puff(W*0.64, horizon*0.17, W*0.065);
    puff(W*0.92, horizon*0.46, W*0.045);
  }

  /* ---------- the stadium bowl behind the outfield ---------- */
  _drawStands(g, park) {
    const { W, H, horizon } = this;
    const cf = fenceAt(park, 0);
    const wt = this.project(this._world(cf.dist, 0, cf.height));
    const wallY = wt ? wt.y : horizon;
    const bot = wallY + 4;
    const top = Math.max(2, bot - H * 0.17);
    const bh = bot - top;
    g.save();
    g.beginPath(); g.rect(0, top, W, bh); g.clip();
    const bowl = g.createLinearGradient(0, top, 0, bot);
    bowl.addColorStop(0, "#333a47"); bowl.addColorStop(1, "#1b1f29");
    g.fillStyle = bowl; g.fillRect(0, top, W, bh);
    g.strokeStyle = "rgba(255,255,255,0.07)"; g.lineWidth = 1;
    for (let i = 1; i < 4; i++) { const y = top + bh*i/4; g.beginPath(); g.moveTo(0,y); g.lineTo(W,y); g.stroke(); }
    // batter's eye (dark center panel)
    const eyeW = W*0.2, eyeX = W/2 - eyeW/2;
    g.fillStyle = "#15321a"; g.fillRect(eyeX, top, eyeW, bh);
    // --- stadium seating: tiered rows of molded seats with aisles ---
    const seatCols = ["#1f4f86", "#1a3f6e", "#245a97", "#2b4a2b"]; // stadium blue/green seat sections
    const nRows = 7;
    const rowH = bh / nRows;
    for (let r = 0; r < nRows; r++) {
      // perspective: back rows (top) are smaller & tighter than front rows
      const depth = r / (nRows - 1);            // 0 = back, 1 = front
      const seatW = 7 + depth * 4;              // 7..11 px
      const gap = 1 + depth * 0.8;
      const stepX = seatW + gap;
      const seatH = rowH * (0.52 + depth * 0.18);
      const yRow = top + r * rowH + (rowH - seatH) / 2;
      const sectionColor = seatCols[r % seatCols.length];
      for (let x = 2; x < W; x += stepX) {
        // aisles: skip a seat every ~14 to carve vertical walkways
        if (Math.floor((x / stepX)) % 14 === 13) continue;
        // leave the batter's eye clear
        if (x + seatW > eyeX - 2 && x < eyeX + eyeW + 2) continue;
        // seat back
        g.fillStyle = sectionColor;
        this._roundRect(g, x, yRow, seatW, seatH, 2); g.fill();
        // seat highlight (occupant / sheen) on the upper portion
        g.fillStyle = "rgba(255,255,255,0.14)";
        g.fillRect(x + 1, yRow + 1, seatW - 2, seatH * 0.34);
      }
      // row shelf shadow for separation between tiers
      g.fillStyle = "rgba(0,0,0,0.28)";
      g.fillRect(0, top + r * rowH + rowH - 1.5, W, 1.5);
    }
    g.fillStyle = "rgba(255,255,255,0.08)"; g.fillRect(0, top, W, 3); // facade cap
    g.restore();
    this._drawLightTower(g, W*0.17, top);
    this._drawLightTower(g, W*0.83, top);
  }
  _drawLightTower(g, x, standTop) {
    const { H } = this;
    const poleTop = standTop - H*0.1;
    g.strokeStyle = "#3b4150"; g.lineWidth = 3;
    g.beginPath(); g.moveTo(x, standTop); g.lineTo(x, poleTop); g.stroke();
    const bw = 34, bhh = 16, bx = x - bw/2, by = poleTop - bhh;
    g.fillStyle = "#2b303b"; g.fillRect(bx, by, bw, bhh);
    for (let r = 0; r < 2; r++) for (let c = 0; c < 4; c++) {
      g.fillStyle = "#fff7c2";
      g.beginPath(); g.arc(bx + 6 + c*8, by + 5 + r*7, 2.4, 0, Math.PI*2); g.fill();
    }
    const gg = g.createRadialGradient(x, by, 0, x, by, 30);
    gg.addColorStop(0, "rgba(255,247,194,0.35)"); gg.addColorStop(1, "rgba(255,247,194,0)");
    g.fillStyle = gg; g.beginPath(); g.arc(x, by, 30, 0, Math.PI*2); g.fill();
  }

  /* ---------- the field ---------- */
  _drawStripes(g, park) {
    const step = 6;
    const home = this.project({ x: 0, y: 0, z: 0 });
    if (!home) return;
    let k = 0;
    for (let a = -45; a < 45; a += step, k++) {
      const a2 = Math.min(45, a + step);
      const o1 = this.project(this._world(fenceAt(park, a).dist, a));
      const o2 = this.project(this._world(fenceAt(park, a2).dist, a2));
      if (!o1 || !o2) continue;
      g.beginPath();
      g.moveTo(home.x, home.y); g.lineTo(o1.x, o1.y); g.lineTo(o2.x, o2.y); g.closePath();
      g.fillStyle = (k % 2 === 0) ? this._shade(park.grass, 14) : this._shade(park.grass, -4);
      g.fill();
      g.strokeStyle = g.fillStyle; g.lineWidth = 1; g.stroke(); // hide wedge seams
    }
  }
  _drawWarningTrack(g, park) {
    const track = 12, outer = [], inner = [];
    for (let a = -45; a <= 45; a += 3) {
      const f = fenceAt(park, a);
      outer.push(this._world(f.dist, a));
      inner.push(this._world(Math.max(5, f.dist - track), a));
    }
    g.beginPath();
    this._poly(g, outer, false);
    for (let i = inner.length - 1; i >= 0; i--) {
      const s = this.project(inner[i]); if (s) g.lineTo(s.x, s.y);
    }
    g.closePath();
    g.fillStyle = this._shade(park.dirt, -4); g.fill();
  }
  _drawInfield(g, park) {
    const S = 63.64; // a base 90ft down a ±45° line
    const HP = { x: 0, z: 0 }, B1 = { x: S, z: S }, B2 = { x: 2*S, z: 0 }, B3 = { x: S, z: -S };
    const C = { x: S, z: 0 }; // infield center (~the mound)
    const scale = (p, f) => ({ x: C.x + (p.x - C.x)*f, z: C.z + (p.z - C.z)*f, y: 0 });
    const diamond = [HP, B1, B2, B3];
    // dirt base-path ring = big dirt diamond with a grass diamond punched out
    g.beginPath(); this._poly(g, diamond.map(p => scale(p, 1.12)), true); g.fillStyle = park.dirt; g.fill();
    g.beginPath(); this._poly(g, diamond.map(p => scale(p, 0.82)), true); g.fillStyle = this._shade(park.grass, 12); g.fill();
    g.beginPath(); this._poly(g, diamond.map(p => scale(p, 1.12)), true);
    g.strokeStyle = "rgba(255,255,255,0.22)"; g.lineWidth = 1.5; g.stroke();
    // mound + rubber
    this._dirtCircle(g, park, { x: 60.5, z: 0 }, 9);
    const rub = this.project({ x: 60.5, z: 0, y: 0 });
    if (rub) { g.fillStyle = "#f2f2f2"; const w = Math.max(2, rub.scale*0.9); g.fillRect(rub.x - w/2, rub.y - 1.5, w, 3); }
    // home-plate dirt + the bags
    this._dirtCircle(g, park, HP, 9);
    for (const b of [B1, B2, B3]) this._base(g, b);
    this._homePlate(g, HP);
  }
  _dirtCircle(g, park, center, rad) {
    const pts = [];
    for (let a = 0; a <= 360; a += 20) {
      const r = a * Math.PI / 180;
      pts.push({ x: center.x + rad*Math.cos(r), z: center.z + rad*Math.sin(r), y: 0 });
    }
    g.beginPath(); if (this._poly(g, pts, true)) { g.fillStyle = park.dirt; g.fill(); }
  }
  _base(g, b) {
    const s = this.project({ x: b.x, z: b.z, y: 0 }); if (!s) return;
    const w = Math.max(3, s.scale * 1.4);
    g.save(); g.translate(s.x, s.y); g.rotate(Math.PI/4);
    g.fillStyle = "#ffffff"; g.fillRect(-w/2, -w/2, w, w);
    g.restore();
  }
  _homePlate(g, hp) {
    const s = this.project({ x: hp.x, z: hp.z, y: 0 }); if (!s) return;
    const w = Math.max(4, s.scale * 1.6);
    g.fillStyle = "#ffffff";
    g.beginPath();
    g.moveTo(s.x - w/2, s.y - w/2); g.lineTo(s.x + w/2, s.y - w/2);
    g.lineTo(s.x + w/2, s.y); g.lineTo(s.x, s.y + w/2); g.lineTo(s.x - w/2, s.y);
    g.closePath(); g.fill();
  }
  _drawFoulLines(g, park) {
    g.strokeStyle = "rgba(255,255,255,0.9)"; g.lineWidth = 3;
    const home = this.project({ x: 0, y: 0, z: 0 });
    for (const sign of [-1, 1]) {
      const f = fenceAt(park, sign * 45);
      const pole = this.project(this._world(f.dist, sign * 45));
      if (home && pole) { g.beginPath(); g.moveTo(home.x, home.y); g.lineTo(pole.x, pole.y); g.stroke(); }
    }
  }
  _drawWall(g, park) {
    const base = [], top = [];
    for (let a = -45; a <= 45; a += 2) {
      const f = fenceAt(park, a);
      const b = this.project(this._world(f.dist, a, 0));
      const t = this.project(this._world(f.dist, a, f.height));
      if (b && t) { base.push(b); top.push(t); }
    }
    if (!base.length) return;
    let minY = Infinity, maxY = -Infinity;
    for (const p of top) minY = Math.min(minY, p.y);
    for (const p of base) maxY = Math.max(maxY, p.y);
    // padded wall face
    g.beginPath();
    g.moveTo(base[0].x, base[0].y);
    for (const p of base) g.lineTo(p.x, p.y);
    for (let i = top.length - 1; i >= 0; i--) g.lineTo(top[i].x, top[i].y);
    g.closePath();
    const wg = g.createLinearGradient(0, minY, 0, maxY);
    wg.addColorStop(0, this._shade(park.wall, 18));
    wg.addColorStop(1, this._shade(park.wall, -18));
    g.fillStyle = wg; g.fill();
    g.strokeStyle = "rgba(0,0,0,0.18)"; g.lineWidth = 1;
    for (let i = 0; i < top.length; i += 4) { g.beginPath(); g.moveTo(base[i].x, base[i].y); g.lineTo(top[i].x, top[i].y); g.stroke(); }
    // --- HOME RUN zone: gold glow ribbon above the wall ---
    const glow = 15;
    g.beginPath();
    g.moveTo(top[0].x, top[0].y);
    for (const p of top) g.lineTo(p.x, p.y);
    for (let i = top.length - 1; i >= 0; i--) g.lineTo(top[i].x, top[i].y - glow);
    g.closePath();
    const hg = g.createLinearGradient(0, minY - glow, 0, minY);
    hg.addColorStop(0, "rgba(255,210,0,0)");
    hg.addColorStop(1, "rgba(255,210,0,0.5)");
    g.fillStyle = hg; g.fill();
    // bright yellow HR rail
    g.strokeStyle = "#ffd400"; g.lineWidth = 3;
    g.shadowColor = "rgba(255,212,0,0.9)"; g.shadowBlur = 8;
    g.beginPath(); g.moveTo(top[0].x, top[0].y);
    for (const p of top) g.lineTo(p.x, p.y);
    g.stroke(); g.shadowBlur = 0;
    // label
    const mid = this.project(this._world(fenceAt(park,0).dist, 0, fenceAt(park,0).height));
    if (mid) {
      g.font = "900 11px system-ui, sans-serif"; g.textAlign = "center";
      g.fillStyle = "rgba(0,0,0,0.55)"; g.fillText("⚾ HOME RUN ZONE", mid.x + 1, mid.y - glow - 3);
      g.fillStyle = "#ffe14d"; g.fillText("⚾ HOME RUN ZONE", mid.x, mid.y - glow - 4);
    }
  }
  _drawFoulPoles(g, park) {
    for (const sign of [-1, 1]) {
      const f = fenceAt(park, sign * 45);
      const b = this.project(this._world(f.dist, sign * 45, 0));
      const t = this.project(this._world(f.dist, sign * 45, f.height + 40));
      if (!b || !t) continue;
      g.strokeStyle = "#ffd400"; g.lineWidth = Math.max(2, b.scale * 0.6);
      g.shadowColor = "rgba(255,212,0,0.8)"; g.shadowBlur = 6;
      g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(t.x, t.y); g.stroke(); g.shadowBlur = 0;
    }
  }
  _drawDistanceMarkers(g, park) {
    g.font = "bold 12px system-ui, sans-serif"; g.textAlign = "center";
    for (const a of [-45, 0, 45]) {
      const f = fenceAt(park, a);
      const s = this.project(this._world(f.dist, a, f.height + 7));
      if (!s) continue;
      g.lineWidth = 3; g.strokeStyle = "rgba(0,0,0,0.6)"; g.strokeText(Math.round(f.dist) + "'", s.x, s.y);
      g.fillStyle = "#ffffff"; g.fillText(Math.round(f.dist) + "'", s.x, s.y);
    }
  }

  drawBall(park, worldPt, trail) {
    this.drawStadium(park);
    const { ctx } = this;
    // trail — HitTrax lime trajectory with glow
    ctx.save();
    ctx.strokeStyle = "rgba(140,198,63,0.95)"; ctx.lineWidth = 3;
    ctx.shadowColor = "rgba(140,198,63,0.9)"; ctx.shadowBlur = 10;
    ctx.beginPath();
    let started = false;
    for (const w of trail) {
      const s = this.project(w); if (!s) continue;
      if (!started) { ctx.moveTo(s.x, s.y); started = true; } else ctx.lineTo(s.x, s.y);
    }
    ctx.stroke();
    ctx.restore();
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
