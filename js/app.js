// Dinger Lab — main app: players, game loop, stadium renderer, scoring.
"use strict";

/* ----------------------------- State ----------------------------- */
const LS_PROFILES = "dinger_profiles_v1";
const LS_LAST = "dinger_last_player";

const state = {
  profiles: [],
  playerId: null,
  parkKey: "truist",
  detectMode: "ai",       // 'ai' | 'sound' | 'manual'
  // game setup (gear)
  env: "tee",
  useNet: true,
  netFt: 0,
  ballKey: "baseball",
  batKey: "usssa",
  sensitivity: "med",     // crack-detection sensitivity: low | med | high
  sensor: null,           // audio (SwingSensor)
  replay: null,           // rolling frame buffer for slow-mo swing replay
  pose: null,             // skeletal pose tracking (PoseSensor / MoveNet)
  aiv: null,              // object detection (AIVision / COCO-SSD) — reserved for ball stage
  sensorOn: false,
  live: false,            // user has tapped START HITTING (else skeleton-only, no hits)
  analyzing: false,       // film-review mode: analyzing an uploaded video
  _analysisUrl: null,
  ballWatch: null,        // ball-off-tee contact detector
  awaitBall: false,       // waiting for the user to tap the ball on the tee
  mode: "frame",          // 'frame' | 'flight' | 'result'
  session: null,          // { swings:[], count, maxDist, hr, bestEV }
  lastLevel: 0,
  lastPose: null,         // latest pose {keypoints, box, wristPath}
  lastDets: [],           // latest object detections (if COCO used)
  lastBatPath: [],
  anim: null,
  // diagnostics (on by default during the test phase; tap status chip to hide)
  showDiag: true,
  diag: { dtMs: null, ev: null, measured: false, attack: null, swings: 0 },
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
  const netMs = opts.netMs ?? null;
  const maxEV = player.maxEV;
  const ball = BALL_TYPES[state.ballKey] || BALL_TYPES.baseball;
  const bat = BAT_TYPES[state.batKey] || BAT_TYPES.usssa;
  const gearEV = ball.evMult * bat.evMult;

  let quality, exitVelo, launchAngle, measured = false;

  // BEST CASE: a real acoustic measurement from the crack→net-thud timing.
  const measuredEV = (netMs && state.netFt) ? exitVeloFromNet(state.netFt, netMs) : null;

  if (measuredEV != null) {
    measured = true;
    exitVelo = clamp(measuredEV, 10, 125);           // physically measured — no gear fudge
    quality = clamp(exitVelo / maxEV, 0.35, 1.1);
    launchAngle = vision
      ? clamp(vision.attackAngleDeg * 0.9 + gaussian(6, 4), -22, 52)
      : clamp(gaussian(16, 9), -15, 45);             // tee-ish spread when no camera angle
  } else if (vision) {
    // VISION: distance driven by measured swing speed + contact; a heard crack sharpens grade.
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

  // Gear (bat pop + ball liveliness) scales a GUESSED velo; a measured one stands on its own.
  if (!measured) exitVelo = clamp(exitVelo * gearEV, 10, 130);

  // Spray: hitters tend to pull. R bats pull to LF (negative), L bats to RF (+).
  const pull = player.bats === "L" ? 9 : -9;
  const spray = clamp(gaussian(pull * 0.5, 20), -48, 48);

  const hit = simulateHit({
    exitVeloMph: exitVelo,
    launchAngleDeg: launchAngle,
    sprayAngleDeg: spray,
    airDensityFactor: park.airDensityFactor || 1,
    ball,
  });
  hit.quality = quality;
  hit.measured = measured;
  hit.grade = gradeContact(exitVelo, maxEV);
  hit.result = classifyResult(hit, park);
  hit.netFt = (state.useNet && state.netFt) ? state.netFt : null;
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
    // persistent per-swing log for progress/trends (cap to last 500)
    p.log = p.log || [];
    p.log.push({
      t: Date.now(),
      ev: Math.round(hit.exitVeloMph),
      dist: Math.round(hit.carryFt),
      la: Math.round(hit.launchAngleDeg),
      hr: !!hit.result.hr,
      measured: !!hit.measured,
    });
    if (p.log.length > 500) p.log = p.log.slice(-500);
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

  drawFrameHUD(level, mode, ai) {
    const { ctx, W, H } = this;
    ctx.clearRect(0, 0, W, H);
    // reticle on the tee zone
    ctx.strokeStyle = "rgba(255,255,255,0.4)";
    ctx.lineWidth = 2;
    const cx = W / 2, cy = H * 0.72, r = Math.min(W, H) * 0.12;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx - r - 10, cy); ctx.lineTo(cx - r + 10, cy);
    ctx.moveTo(cx + r - 10, cy); ctx.lineTo(cx + r + 10, cy);
    ctx.moveTo(cx, cy - r - 10); ctx.lineTo(cx, cy - r + 10);
    ctx.moveTo(cx, cy + r - 10); ctx.lineTo(cx, cy + r + 10); ctx.stroke();

    // AI overlay: skeleton (pose) + ball ring, or labeled boxes (object detection)
    if (ai && ai.video) {
      if (ai.pose) {
        this._drawPose(ai.pose, ai.video);
        if (ai.dets && ai.dets.length) this._drawAI(ai.dets, [], ai.video);
      } else {
        this._drawAI(ai.dets || [], ai.batPath || [], ai.video);
      }
      if (ai.ballWatch) this._drawBallWatch(ai.ballWatch, ai.video, ai.awaitBall);
    }

    // VU meter (modes that listen)
    if (mode === "sound" || mode === "ai") {
      const mw = W * 0.6, mh = 10, mx = (W - mw) / 2, my = H - 40;
      ctx.fillStyle = "rgba(0,0,0,0.35)"; ctx.fillRect(mx, my, mw, mh);
      ctx.fillStyle = level > 0.6 ? "#ff5252" : level > 0.3 ? "#ffd54f" : "#8cc63f";
      ctx.fillRect(mx, my, mw * Math.min(1, level), mh);
    }
  }

  // Map AI detections (video-pixel coords) onto the object-fit:cover canvas.
  _drawAI(dets, batPath, video) {
    const { ctx, W, H } = this;
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    const scale = Math.max(W / vw, H / vh);
    const ox = (W - vw * scale) / 2, oy = (H - vh * scale) / 2;
    const mx = x => ox + x * scale, my = y => oy + y * scale, ms = s => s * scale;

    // bat path (lime, glowing)
    if (batPath.length > 1) {
      ctx.save();
      ctx.strokeStyle = "rgba(140,198,63,0.9)"; ctx.lineWidth = 3;
      ctx.shadowColor = "rgba(140,198,63,0.9)"; ctx.shadowBlur = 8;
      ctx.beginPath();
      batPath.forEach((p, i) => { const X = mx(p.x), Y = my(p.y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.stroke();
      ctx.restore();
    }

    for (const d of dets) {
      const x = mx(d.x), y = my(d.y), w = ms(d.w), h = ms(d.h);
      if (d.role === "batter") {
        ctx.strokeStyle = "rgba(226,59,59,0.95)"; ctx.lineWidth = 3;
        this._roundRect(ctx, x, y, w, h, 8); ctx.stroke();
        this._tag(ctx, "BATTER", x, y, "#e23b3b");
      } else if (d.role === "bat") {
        ctx.strokeStyle = "rgba(140,198,63,0.95)"; ctx.lineWidth = 2.5;
        this._roundRect(ctx, x, y, w, h, 6); ctx.stroke();
        this._tag(ctx, "BAT", x, y, "#8cc63f");
      } else if (d.role === "ball") {
        const bx = x + w / 2, by = y + h / 2, br = Math.max(w, h) / 2 + 4;
        ctx.save();
        ctx.strokeStyle = "rgba(255,212,0,0.95)"; ctx.lineWidth = 3;
        ctx.shadowColor = "rgba(255,212,0,0.9)"; ctx.shadowBlur = 8;
        ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
        this._tag(ctx, "BALL", bx - br, by - br, "#ffd400");
      }
    }
  }
  _tag(ctx, text, x, y, color) {
    ctx.font = "bold 10px system-ui, sans-serif"; ctx.textAlign = "left";
    const w = ctx.measureText(text).width + 8;
    ctx.fillStyle = color; ctx.fillRect(x, Math.max(0, y - 14), w, 13);
    ctx.fillStyle = "#07120a"; ctx.fillText(text, x + 4, Math.max(10, y - 4));
  }

  // The locked ball marker (ball-off-tee trigger) + the "tap the ball" prompt.
  _drawBallWatch(bw, video, awaitBall) {
    const { ctx, W, H } = this;
    if (awaitBall) {
      const txt = "👆 Tap the ball on the tee";
      ctx.font = "900 16px system-ui, sans-serif"; ctx.textAlign = "center";
      const w = ctx.measureText(txt).width + 28, x = W / 2 - w / 2, y = H * 0.4;
      ctx.fillStyle = "rgba(5,10,18,.82)"; this._roundRect(ctx, x, y, w, 40, 10); ctx.fill();
      ctx.fillStyle = "#ffd400"; ctx.fillText(txt, W / 2, y + 26);
      return;
    }
    if (!bw.locked) return;
    const vw = video.videoWidth, vh = video.videoHeight; if (!vw) return;
    const scale = Math.max(W / vw, H / vh), dw = vw * scale, dh = vh * scale;
    const ox = (W - dw) / 2, oy = (H - dh) / 2;
    const cx = ox + bw.nx * dw, cy = oy + bw.ny * dh;
    const ready = !!bw.baseline;
    ctx.save();
    ctx.strokeStyle = ready ? "rgba(140,198,63,0.95)" : "rgba(255,212,0,0.9)";
    ctx.lineWidth = 3; ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = 8;
    ctx.beginPath(); ctx.arc(cx, cy, 20, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
    this._tag(ctx, ready ? "BALL ✓" : "locking…", cx - 20, cy - 20, ready ? "#8cc63f" : "#ffd400");
  }

  // Draw the MoveNet skeleton + red batter box + lime bat (wrist) path.
  _drawPose(pose, video) {
    if (!pose) return;
    const { ctx, W, H } = this;
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    const scale = Math.max(W / vw, H / vh);
    const ox = (W - vw * scale) / 2, oy = (H - vh * scale) / 2;
    const mx = x => ox + x * scale, my = y => oy + y * scale, ms = s => s * scale;
    const kps = pose.keypoints || [];

    // red batter outline
    if (pose.box) {
      const b = pose.box, pad = ms(14);
      ctx.strokeStyle = "rgba(226,59,59,0.95)"; ctx.lineWidth = 3;
      this._roundRect(ctx, mx(b.x) - pad, my(b.y) - pad, ms(b.w) + pad * 2, ms(b.h) + pad * 2, 10);
      ctx.stroke();
      this._tag(ctx, "BATTER", mx(b.x) - pad, my(b.y) - pad, "#e23b3b");
    }
    // skeleton
    ctx.strokeStyle = "rgba(255,255,255,0.85)"; ctx.lineWidth = 2.5;
    for (const [a, b] of POSE_EDGES) {
      const ka = kps[a], kb = kps[b];
      if (!ka || !kb || (ka.score || 0) < 0.3 || (kb.score || 0) < 0.3) continue;
      ctx.beginPath(); ctx.moveTo(mx(ka.x), my(ka.y)); ctx.lineTo(mx(kb.x), my(kb.y)); ctx.stroke();
    }
    // joints
    for (const k of kps) {
      if ((k.score || 0) < 0.3) continue;
      ctx.fillStyle = "rgba(140,198,63,0.95)";
      ctx.beginPath(); ctx.arc(mx(k.x), my(k.y), 3, 0, Math.PI * 2); ctx.fill();
    }
    // wrists highlighted
    for (const idx of [9, 10]) {
      const k = kps[idx]; if (!k || (k.score || 0) < 0.3) continue;
      ctx.fillStyle = "#ffd400";
      ctx.beginPath(); ctx.arc(mx(k.x), my(k.y), 5, 0, Math.PI * 2); ctx.fill();
    }
    // bat/hand path
    const wp = pose.wristPath;
    if (wp && wp.length > 1) {
      ctx.save();
      ctx.strokeStyle = "rgba(140,198,63,0.9)"; ctx.lineWidth = 3;
      ctx.shadowColor = "rgba(140,198,63,0.9)"; ctx.shadowBlur = 8;
      ctx.beginPath();
      wp.forEach((p, i) => { const X = mx(p.x), Y = my(p.y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.stroke(); ctx.restore();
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

  // One frame of the slow-mo swing replay: the stored camera frame (cover-fit)
  // with the bat/wrist path drawn up to this moment, plus a SLO-MO badge.
  drawReplayFrame(clip, idx) {
    const { ctx, W, H } = this;
    const fr = clip[idx]; if (!fr) return;
    const c = fr.canvas, vw = c.width, vh = c.height;
    const scale = Math.max(W / vw, H / vh);
    const dw = vw * scale, dh = vh * scale, ox = (W - dw) / 2, oy = (H - dh) / 2;
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(c, ox, oy, dw, dh);
    // bat path so far (normalized → cover rect)
    const p = fr.path;
    if (p && p.length > 1) {
      ctx.save();
      ctx.strokeStyle = "rgba(140,198,63,0.95)"; ctx.lineWidth = 4;
      ctx.shadowColor = "rgba(140,198,63,0.9)"; ctx.shadowBlur = 10;
      ctx.beginPath();
      p.forEach((pt, i) => { const X = ox + pt.x * dw, Y = oy + pt.y * dh; i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.stroke();
      const tip = p[p.length - 1];
      ctx.fillStyle = "#ffd400";
      ctx.beginPath(); ctx.arc(ox + tip.x * dw, oy + tip.y * dh, 6, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    // badge
    ctx.fillStyle = "rgba(5,10,18,.72)"; ctx.fillRect(0, 0, W, 34);
    ctx.fillStyle = "#8cc63f"; ctx.font = "900 15px system-ui, sans-serif"; ctx.textAlign = "left";
    ctx.fillText("⏪ SLO-MO · BAT PATH", 12, 23);
    ctx.fillStyle = "#8aa0bd"; ctx.textAlign = "right";
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.fillText("tap ‹ Back to exit", W - 12, 22);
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

/* ------------------ Ball-off-tee contact trigger ----------------- */
// Watches a small region at the ball's location. A real hit makes the ball
// LEAVE that spot — a sustained change there = contact. Body/bat motion
// elsewhere is ignored, and a hand/bat briefly passing through is rejected by
// requiring the change to persist (the ball doesn't come back; a hand does).
class BallWatch {
  constructor(video) {
    this.video = video;
    this.w = 160;
    this.c = document.createElement("canvas");
    this.ctx = this.c.getContext("2d", { willReadFrequently: true });
    this.nx = 0; this.ny = 0; this.roi = 9;
    this.armed = false; this.locked = false;
    this.baseline = null; this._lastM = null; this._stable = 0;
    this._pending = null; this.lastAt = 0;
    this.onContact = null;
    this._raf = null;
  }
  lock(nx, ny) { this.nx = nx; this.ny = ny; this.locked = true; this.armed = true; this.baseline = null; this._stable = 0; this._pending = null; }
  start() { if (!this._raf) this._loop(); }
  stop() { this.armed = false; if (this._raf) cancelAnimationFrame(this._raf); this._raf = null; }
  _loop() { this._tick(performance.now()); this._raf = requestAnimationFrame(() => this._loop()); }
  _sample() {
    const v = this.video; if (!v || !v.videoWidth) return null;
    const h = Math.round(this.w * v.videoHeight / v.videoWidth);
    this.c.width = this.w; this.c.height = h;
    try { this.ctx.drawImage(v, 0, 0, this.w, h); } catch { return null; }
    const cx = Math.round(this.nx * this.w), cy = Math.round(this.ny * h), r = this.roi;
    let d; try { d = this.ctx.getImageData(Math.max(0, cx - r), Math.max(0, cy - r), r * 2, r * 2).data; } catch { return null; }
    let R = 0, G = 0, B = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; }
    return n ? { r: R / n, g: G / n, b: B / n } : null;
  }
  _diff(m, b) { return Math.abs(m.r - b.r) + Math.abs(m.g - b.g) + Math.abs(m.b - b.b); }
  _tick(t) {
    if (!this.armed || !this.locked) return;
    const m = this._sample(); if (!m) return;
    if (!this.baseline) {                       // settle, then lock baseline (ball on tee)
      if (this._lastM && this._diff(m, this._lastM) < 16) this._stable++; else this._stable = 0;
      this._lastM = m;
      if (this._stable > 5) { this.baseline = { ...m }; }
      return;
    }
    const diff = this._diff(m, this.baseline);
    // after a hit, wait until a new ball is placed (ROI back near baseline) before re-arming
    if (this._needReset) { if (diff < 30) this._needReset = false; this._pending = null; return; }
    if (!this._pending) {
      if (diff > 46) this._pending = { t };
    } else if (t - this._pending.t > 200) {      // changed and STILL changed → ball gone
      this._pending = null;
      if (diff > 46 && t - this.lastAt > 1200) {
        this.lastAt = t; this._needReset = true;  // don't fire again until a new ball is placed
        if (this.onContact) this.onContact();
      }
    } else if (diff <= 46) {
      this._pending = null;                      // transient (hand/bat passed) — ignore
    }
  }
}

/* ------------------ Slow-mo swing replay buffer ------------------ */
// Rolling buffer of recent downscaled camera frames + the (normalized) bat/
// wrist path, so after a hit we can replay the actual swing in slow motion.
class ReplayRecorder {
  constructor(video, { w = 240, maxFrames = 40, minGapMs = 50 } = {}) {
    this.video = video;
    this.w = w; this.maxFrames = maxFrames; this.minGapMs = minGapMs;
    this.pool = []; this.frames = []; this.head = 0; this._last = 0; this.h = 0;
  }
  capture(path) {
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    const now = performance.now();
    if (now - this._last < this.minGapMs) return;
    this._last = now;
    this.h = Math.round(this.w * v.videoHeight / v.videoWidth);
    let c = this.pool[this.head];
    if (!c) { c = document.createElement("canvas"); this.pool[this.head] = c; }
    c.width = this.w; c.height = this.h;
    try { c.getContext("2d").drawImage(v, 0, 0, this.w, this.h); } catch { return; }
    // store path normalized to the video frame so it maps onto any draw size
    const np = (path || []).map(p => ({ x: p.x / v.videoWidth, y: p.y / v.videoHeight }));
    this.frames.push({ canvas: c, path: np });
    if (this.frames.length > this.maxFrames) this.frames.shift();
    this.head = (this.head + 1) % this.maxFrames;
  }
  clip() { return this.frames.slice(); }
  clear() { this.frames = []; }
}

function playReplay(done) {
  const clip = state.replay ? state.replay.clip() : null;
  if (!clip || clip.length < 5) { done(); return; }
  state.mode = "replay";
  let i = 0, last = null;
  const frameDur = 95;  // ms/frame → slow playback of ~20fps capture
  function step(ts) {
    if (state.mode !== "replay") return;   // bailed out (back pressed)
    if (last === null) last = ts;
    if (ts - last >= frameDur) { i++; last = ts; }
    if (i >= clip.length) { done(); return; }
    stadium.drawReplayFrame(clip, i);
    state.anim = requestAnimationFrame(step);
  }
  state.anim = requestAnimationFrame(step);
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
  // hold on the landing, then play the slow-mo swing replay, then go live again
  setTimeout(() => {
    hideResult();
    playReplay(() => {
      state.mode = "frame";
      if (state.replay) state.replay.clear();
      rearmSensors();
    });
  }, 2600);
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
  const st = (hit.grade && hit.grade.stars) || 0;
  $("#resStars").textContent = "★★★★★☆☆☆☆☆".slice(5 - st, 10 - st);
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
  // measured vs estimated + net info
  const meta = $("#resMeta");
  const bits = [hit.measured ? "📏 Measured exit velo" : "≈ Estimated"];
  if (hit.netFt) bits.push("net @ " + hit.netFt + "′");
  meta.textContent = bits.join("  ·  ");
  // diagnostics snapshot
  state.diag.ev = Math.round(hit.exitVeloMph);
  state.diag.measured = hit.measured;
  state.diag.attack = hit.vision ? hit.vision.attackAngleDeg : null;
  state.diag.swings++;
  updateDiag();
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

// Crack-detection sensitivity presets (retunable live during a session).
const SENSITIVITY = {
  low:  { label: "Low (fewest false hits)",  crackSnr: 10, worklet: { absFloor: 0.035, snrTrigger: 6, transientRatio: 4.0 } },
  med:  { label: "Medium (recommended)",     crackSnr: 7,  worklet: { absFloor: 0.020, snrTrigger: 4, transientRatio: 3.0 } },
  high: { label: "High (catches soft hits)", crackSnr: 5,  worklet: { absFloor: 0.012, snrTrigger: 3, transientRatio: 2.2 } },
};

const DETECT_MODES = [
  { key: "ai", emoji: "🤖", name: "AI Auto — Tee cam (RECOMMENDED)", desc: "Tracks your skeleton + bat path. Tap START HITTING, then tap the ball on the tee — it fires the instant the ball LEAVES the tee (precise, no false triggers). SWING button is a backup." },
  { key: "sound", emoji: "🔊", name: "Sound only", desc: "Just listens for the crack. Fast on any phone, no AI download." },
  { key: "manual", emoji: "👆", name: "Manual tap", desc: "No mic or AI — tap the SWING button to simulate a hit. Great for demos." },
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
  if (mode === "manual") return "👆 Tap SWING to hit";
  if (!state.live) return (mode === "ai") ? "🦴 Skeleton + bat path · tap START HITTING" : "⏸ Paused · tap START HITTING";
  const net = state.sensor && state.sensor.listenNet;
  if (mode === "ai") return state.awaitBall ? "👆 Tap the ball on the tee to lock it" : "🟢 LIVE — swing away!";
  return net ? "🟢 LIVE — swing into the net!" : "🟢 LIVE — listening for the crack!";
}

function renderFrameHUD() {
  if (!stadium) return;
  const cam = document.getElementById("cam");
  let ai = null;
  if (state.pose) ai = { pose: state.lastPose, dets: state.lastDets, video: cam };
  else if (state.aiv) ai = { dets: state.lastDets, batPath: state.lastBatPath, video: cam };
  if (ai) { ai.ballWatch = state.ballWatch; ai.awaitBall = state.awaitBall; }
  stadium.drawFrameHUD(state.lastLevel, state.detectMode, ai);
  // feed the slow-mo buffer with the live frame + current bat path
  if (state.replay && state.mode === "frame") {
    const wp = (state.lastPose && state.lastPose.wristPath) || [];
    state.replay.capture(wp);
  }
  updateDiag();
}

// Live subsystem readout so a real-phone test shows WHAT is/ isn't working.
function updateDiag() {
  const el = document.getElementById("diagPanel");
  if (!el) return;
  el.classList.toggle("show", !!state.showDiag);
  if (!state.showDiag) return;

  const s = state.sensor, d = state.diag;
  const lines = [];
  // audio engine
  if (s) {
    const eng = s.useWorklet ? '<b class="ok">AudioWorklet</b> (sample-accurate)' : '<span class="bad">rAF fallback</span> (±~8mph)';
    lines.push("🎤 " + eng);
    const bars = "▁▂▃▄▅▆▇█";
    const lvl = bars[Math.min(7, Math.floor(state.lastLevel * 8))] || "▁";
    lines.push("   level " + lvl + "  " + (s.listenNet ? "net@" + state.netFt + "ft" : "no-net"));
  } else {
    lines.push('🎤 <span class="bad">mic off</span>');
  }
  // pose
  if (state.pose) {
    const kps = state.lastPose && state.lastPose.keypoints || [];
    const seen = kps.filter(k => (k.score || 0) > 0.3).length;
    lines.push("🦴 pose " + (seen ? '<b class="ok">tracking</b> ' + seen + "/17" : '<span class="bad">no body seen</span>'));
  }
  // ball-off-tee trigger status
  if (state.ballWatch) {
    const bw = state.ballWatch;
    let bl = "⚾ trigger: ";
    if (!state.live) bl += "paused (tap START HITTING)";
    else if (state.awaitBall) bl += '<span class="bad">tap the ball</span>';
    else if (!bw.locked) bl += "no ball";
    else if (!bw.baseline) bl += "<b>locking…</b>";
    else bl += '<b class="ok">armed — ball-off-tee</b>';
    lines.push(bl);
  } else if (state.detectMode === "ai") {
    lines.push('🦴 pose <span class="bad">not loaded</span>');
  }
  // last swing
  if (d.swings) {
    const tag = d.measured ? '<b class="ok">MEASURED</b>' : "estimated";
    let line = "⚾ last: " + tag + "  EV " + (d.ev != null ? d.ev + "mph" : "—");
    if (d.dtMs != null) line += "  Δt " + Math.round(d.dtMs) + "ms";
    if (d.attack != null) line += "  attack " + d.attack + "°";
    lines.push(line);
  } else {
    lines.push("⚾ swing to test…");
  }
  el.innerHTML = lines.join("\n");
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
  state.lastLevel = 0; state.lastDets = []; state.lastBatPath = [];

  const mode = state.detectMode;
  const useSound = (mode === "ai" || mode === "sound");
  const useAI = (mode === "ai");
  const listenNet = !!(state.useNet && state.netFt);

  // Enter skeleton-only (no hits) until the user taps START HITTING.
  state.live = false;
  $("#swingBtn").style.display = (mode === "manual" || mode === "ai") ? "block" : "none";  // SWING = backup in AI
  $("#goLiveBtn").style.display = (mode === "manual") ? "none" : "block";

  // One getUserMedia (SwingSensor) provides both the camera feed and the mic.
  state.sensor = new SwingSensor();
  state.sensor.listenNet = listenNet;
  state.sensor.onContact = (peak, info) => onCrack(peak, info);
  state.sensor.onLevel = (lvl) => {
    state.lastLevel = lvl;
    if (state.mode === "frame") renderFrameHUD();
  };
  try {
    await state.sensor.start(document.getElementById("cam"));
    state.sensorOn = true;
    state.replay = new ReplayRecorder(document.getElementById("cam"));
    state.ballWatch = new BallWatch(document.getElementById("cam"));
    state.ballWatch.onContact = () => onVisionSwing(state.pose ? state.pose.snapshot() : null);
    state.ballWatch.start();
    state.sensor.applySensitivity(SENSITIVITY[state.sensitivity]);
    state.sensor.disarm();   // stays disarmed until the user taps START HITTING

    if (useAI && typeof PoseSensor !== "undefined") {
      state.pose = new PoseSensor(document.getElementById("cam"));
      state.pose.onStatus = (s) => { if (state.mode === "frame") $("#sensorStatus").textContent = s; };
      state.pose.onPose = (data) => {
        state.lastPose = data;
        if (state.mode === "frame") renderFrameHUD();
      };
      state.pose.onSwing = (k) => onVisionSwing(k);   // visual hit trigger (no mic needed)
      const ok = await state.pose.load();
      if (ok) state.pose.start(); else state.pose = null;

      // low-rate ball finder (COCO-SSD) — rings the ball on the tee. Loads in
      // the background so it never delays the skeleton; best-effort.
      if (typeof AIVision !== "undefined") {
        state.aiv = new AIVision(document.getElementById("cam"));
        state.aiv.interval = 1200;            // the ball is static — no need to run fast
        state.aiv.onDetections = (dets) => { state.lastDets = dets.filter(d => d.role === "ball"); };
        state.aiv.load().then(okc => { if (okc && state.aiv) state.aiv.start(); else state.aiv = null; });
      }
    }
    $("#sensorStatus").textContent = statusText(mode);
  } catch (e) {
    state.sensorOn = false;
    $("#swingBtn").style.display = "block";   // fall back to the button
    $("#goLiveBtn").style.display = "none";
    $("#sensorStatus").textContent = "📷 Camera/mic off — use the SWING button";
    renderFrameHUD();
  }
}

// Toggle live hit-detection on/off (skeleton-only when off).
function setLive(on) {
  state.live = !!(on && state.sensorOn);
  const btn = $("#goLiveBtn");
  if (state.live) {
    const m = state.detectMode;
    if ((m === "ai" || m === "sound") && state.mode === "frame" && state.sensor) state.sensor.arm();
    // AI mode fires on the BALL leaving the tee (precise). Ask for the tap.
    if (m === "ai") { state.awaitBall = !(state.ballWatch && state.ballWatch.locked); }
    if (state.pose) state.pose.armed = false;  // swing auto-trigger off (it over-fired)
    btn.textContent = "⏸ PAUSE"; btn.classList.add("live");
  } else {
    if (state.sensor) state.sensor.disarm();
    if (state.pose) state.pose.armed = false;
    state.awaitBall = false;
    btn.textContent = "▶︎ START HITTING"; btn.classList.remove("live");
  }
  if (state.mode === "frame") $("#sensorStatus").textContent = sensorReadyText();
}

/* -------------------- Video film-review mode -------------------- */
async function startAnalysis(file) {
  const player = currentPlayer();
  if (!player) { alert("Pick or add a player first!"); return; }
  const url = URL.createObjectURL(file);
  state._analysisUrl = url;
  showScreen("gameScreen");
  $("#gamePlayerName").textContent = player.name;
  $("#gameParkName").textContent = BALLPARKS[state.parkKey].name + " · film review";
  if (!stadium) stadium = new Stadium(stadiumCanvas());
  stadium.resize();
  newSession();
  state.analyzing = true; state.live = false; state.mode = "frame";
  state.lastPose = null; state.lastDets = [];

  const cam = document.getElementById("cam");
  cam.srcObject = null;
  cam.src = url;
  cam.muted = false; cam.loop = true; cam.controls = false;   // loop so it's easy to catch contact
  cam.setAttribute("playsinline", "");
  cam.play().catch(() => {});

  $("#swingBtn").style.display = "none";
  $("#goLiveBtn").style.display = "none";
  $("#markBtn").style.display = "block";
  $("#sensorStatus").textContent = "🎞️ Film review — tap MARK HIT at contact";

  state.replay = new ReplayRecorder(cam);
  if (typeof PoseSensor !== "undefined") {
    state.pose = new PoseSensor(cam);
    state.pose.onStatus = (s) => { if (state.mode === "frame") $("#sensorStatus").textContent = s; };
    state.pose.onPose = (data) => { state.lastPose = data; if (state.mode === "frame") renderFrameHUD(); };
    const ok = await state.pose.load();
    if (ok) state.pose.start(); else state.pose = null;
    if (state.mode === "frame") $("#sensorStatus").textContent = "🎞️ Film review — tap MARK HIT at contact";
  }
}

function markHit() {
  if (state.mode !== "frame" || !state.analyzing) return;
  const vision = state.pose ? state.pose.snapshot() : null;
  // footage has no net → estimated EV from the swing (pose) or a default
  playFlight(computeHit(currentPlayer(), BALLPARKS[state.parkKey], { vision, peak: vision ? undefined : 0.6 }));
}

// Tap on the video to lock the ball's spot (ball-off-tee trigger).
function onGameTap(e) {
  if (!state.awaitBall || !state.ballWatch || !stadium) return;
  const cam = document.getElementById("cam");
  const vw = cam.videoWidth, vh = cam.videoHeight; if (!vw) return;
  const rect = document.getElementById("stadium").getBoundingClientRect();
  const t0 = e.touches && e.touches[0] ? e.touches[0] : e;
  const px = t0.clientX - rect.left, py = t0.clientY - rect.top;
  const W = stadium.W, H = stadium.H;
  const scale = Math.max(W / vw, H / vh), dw = vw * scale, dh = vh * scale;
  const ox = (W - dw) / 2, oy = (H - dh) / 2;
  const nx = clamp((px - ox) / dw, 0, 1), ny = clamp((py - oy) / dh, 0, 1);
  state.ballWatch.lock(nx, ny);
  state.awaitBall = false;
  $("#sensorStatus").textContent = "🟢 LIVE — ball locked · swing away!";
}

function rearmSensors() {
  if (!state.sensorOn || !state.live) return;
  const mode = state.detectMode;
  if (mode === "ai" || mode === "sound") state.sensor && state.sensor.arm();
  // AI detection runs continuously as an overlay — no re-arm needed.
}

// Single entry point for a hit — audio crack OR visual swing, shared debounce.
function triggerHit(opts) {
  if (state.mode !== "frame" || !state.live) return;
  const now = performance.now();
  if (now - (state._lastHitAt || 0) < 1200) return;   // one hit per swing
  state._lastHitAt = now;
  state.diag.dtMs = (opts.netMs != null) ? opts.netMs : null;
  playFlight(computeHit(currentPlayer(), BALLPARKS[state.parkKey], opts));
}

// Mic heard a crack (best case: measured EV in a net).
function onCrack(peak, info) {
  const netMs = info ? info.netMs : null;
  const vision = state.pose ? state.pose.snapshot() : null;
  triggerHit({ peak, netMs, vision });
}

// Camera saw a swing — fires even when the iOS mic delivers nothing.
function onVisionSwing(k) {
  triggerHit({ vision: k, peak: 0.6 });   // estimated EV (no audio measurement)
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
  return statusText(state.detectMode);
}

function manualSwing() {
  if (state.mode !== "frame") return;
  if (state.sensor) state.sensor.disarm();
  // predictable test hit: decent-ish contact
  const peak = 0.3 + Math.random() * 0.65;
  playFlight(computeHit(currentPlayer(), BALLPARKS[state.parkKey], { peak }));
}

function endGame() {
  if (state.anim) cancelAnimationFrame(state.anim);
  if (state.analyzing) {
    const cam = document.getElementById("cam");
    cam.pause(); cam.removeAttribute("src"); cam.loop = false; cam.muted = true; cam.load();
    if (state._analysisUrl) { URL.revokeObjectURL(state._analysisUrl); state._analysisUrl = null; }
    state.analyzing = false;
    $("#markBtn").style.display = "none";
  }
  if (state.sensor) state.sensor.stop();
  if (state.pose) state.pose.stop();
  if (state.aiv) state.aiv.stop();
  if (state.ballWatch) state.ballWatch.stop();
  if (state.replay) state.replay.clear();
  state.awaitBall = false;
  state.sensor = null; state.pose = null; state.aiv = null; state.ballWatch = null; state.replay = null;
  state.lastPose = null;
  state.sensorOn = false;
  showScreen("setupScreen");
  renderPlayerList();
}

/* ----------------------- Game-setup (gear) ---------------------- */
function fillSelect(sel, obj, current) {
  sel.innerHTML = "";
  for (const [k, v] of Object.entries(obj)) {
    const o = document.createElement("option");
    o.value = k;
    o.textContent = (v.emoji ? v.emoji + " " : "") + (v.name || v.label || k);
    if (k === current) o.selected = true;
    sel.appendChild(o);
  }
}
function updateNetVisibility() {
  const wrap = document.getElementById("netWrap");
  if (wrap) wrap.style.display = state.useNet ? "flex" : "none";
}
function saveGear() {
  localStorage.setItem("dinger_gear", JSON.stringify({
    env: state.env, useNet: state.useNet, netFt: state.netFt,
    ballKey: state.ballKey, batKey: state.batKey, sensitivity: state.sensitivity,
  }));
}
function loadGear() {
  let g = {};
  try { g = JSON.parse(localStorage.getItem("dinger_gear")) || {}; } catch {}
  state.env = ENVIRONMENTS[g.env] ? g.env : DEFAULT_GEAR.env;
  state.useNet = (g.useNet != null) ? !!g.useNet : true;
  state.netFt = (g.netFt != null) ? g.netFt : DEFAULT_GEAR.netFt;
  state.ballKey = BALL_TYPES[g.ballKey] ? g.ballKey : DEFAULT_GEAR.ball;
  state.batKey = BAT_TYPES[g.batKey] ? g.batKey : DEFAULT_GEAR.bat;
  state.sensitivity = SENSITIVITY[g.sensitivity] ? g.sensitivity : "med";
}
function wireGear() {
  const envSel = $("#fEnv"), ballSel = $("#fBall"), batSel = $("#fBat"), netInput = $("#fNet"), useNet = $("#fUseNet"), sensSel = $("#fSens");
  fillSelect(envSel, ENVIRONMENTS, state.env);
  fillSelect(ballSel, BALL_TYPES, state.ballKey);
  fillSelect(batSel, BAT_TYPES, state.batKey);
  fillSelect(sensSel, SENSITIVITY, state.sensitivity);
  if (!state.netFt) state.netFt = 20;
  netInput.value = state.netFt;
  useNet.checked = state.useNet;
  envSel.onchange = () => { state.env = envSel.value; saveGear(); };
  useNet.onchange = () => { state.useNet = useNet.checked; updateNetVisibility(); saveGear(); };
  ballSel.onchange = () => { state.ballKey = ballSel.value; saveGear(); };
  batSel.onchange = () => { state.batKey = batSel.value; saveGear(); };
  sensSel.onchange = () => {
    state.sensitivity = sensSel.value;
    if (state.sensor) state.sensor.applySensitivity(SENSITIVITY[state.sensitivity]);  // live
    saveGear();
  };
  netInput.oninput = () => { state.netFt = clamp(parseInt(netInput.value) || 0, 5, 120); saveGear(); };
  updateNetVisibility();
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

/* ----------------------- Progress / stats ----------------------- */
function openStats() {
  const p = currentPlayer();
  if (!p) { alert("Pick or add a player first!"); return; }
  $("#statsName").textContent = p.name;
  const log = p.log || [];
  renderStatTiles(p, log);
  drawTrend(log);
  renderSessionList(log);
  showScreen("statsScreen");
}
function renderStatTiles(p, log) {
  const recent = log.slice(-20);
  const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
  const measured = log.filter(s => s.measured).length;
  const tiles = [
    ["Best EV", (p.bestEV || 0) + " mph"],
    ["Best Dist", (p.bestDist || 0) + "′"],
    ["Avg EV (20)", avg(recent.map(s => s.ev)) + " mph"],
    ["Swings", log.length],
    ["Homers", log.filter(s => s.hr).length],
    ["Measured", log.length ? Math.round(measured / log.length * 100) + "%" : "0%"],
  ];
  $("#statTiles").innerHTML = tiles.map(([l, v]) =>
    `<div class="stat-tile"><span>${v}</span><label>${l}</label></div>`).join("");
}
function drawTrend(log) {
  const canvas = $("#trendChart");
  const data = log.slice(-30);
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300, h = 150;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (data.length < 2) {
    ctx.fillStyle = "#8aa0bd"; ctx.font = "12px system-ui"; ctx.textAlign = "center";
    ctx.fillText("Swing a few to see your trend", w / 2, h / 2); return;
  }
  const evs = data.map(s => s.ev);
  const min = Math.min(...evs) - 3, max = Math.max(...evs) + 3;
  const pad = { l: 30, r: 10, t: 12, b: 10 };
  const X = i => pad.l + (w - pad.l - pad.r) * (i / (data.length - 1));
  const Y = v => pad.t + (h - pad.t - pad.b) * (1 - (v - min) / (max - min || 1));
  ctx.strokeStyle = "rgba(255,255,255,.08)"; ctx.fillStyle = "#8aa0bd"; ctx.font = "9px system-ui"; ctx.textAlign = "right";
  [min, (min + max) / 2, max].forEach(v => {
    const y = Y(v); ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(Math.round(v), pad.l - 4, y + 3);
  });
  ctx.strokeStyle = "#8cc63f"; ctx.lineWidth = 2;
  ctx.beginPath(); data.forEach((s, i) => { const x = X(i), y = Y(s.ev); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke();
  data.forEach((s, i) => {
    ctx.fillStyle = s.measured ? "#8cc63f" : "#2f9ae0";
    ctx.beginPath(); ctx.arc(X(i), Y(s.ev), 3, 0, Math.PI * 2); ctx.fill();
  });
}
function renderSessionList(log) {
  const wrap = $("#sessionList");
  if (!log.length) { wrap.innerHTML = '<p class="empty">No swings logged yet — go hit some! ⚾️</p>'; return; }
  const days = {};
  for (const s of log) {
    const key = new Date(s.t).toLocaleDateString();
    (days[key] = days[key] || []).push(s);
  }
  wrap.innerHTML = Object.entries(days).reverse().map(([day, arr]) => {
    const bestEV = Math.max(...arr.map(s => s.ev));
    const bestDist = Math.max(...arr.map(s => s.dist));
    const hrs = arr.filter(s => s.hr).length;
    return `<div class="session-row"><div class="sday">${day}</div>
      <div class="smeta">${arr.length} swings · ${bestEV} mph top · ${bestDist}′ · ${hrs} HR</div></div>`;
  }).join("");
}

/* ---------------------------- Boot ------------------------------ */
function boot() {
  loadProfiles();
  loadGear();
  state.playerId = localStorage.getItem(LS_LAST) || state.profiles[0]?.id || null;
  state.detectMode = localStorage.getItem("dinger_mode") || "ai";
  if (!DETECT_MODES.some(m => m.key === state.detectMode)) state.detectMode = "ai";
  renderPlayerList();
  renderModeList();
  renderParkList();
  wireGear();
  wireForm();
  $("#fEV").value = defaultEVForAge(parseInt($("#fAge").value) || 10);

  $("#playBtn").addEventListener("click", startGame);
  $("#backBtn").addEventListener("click", endGame);
  $("#swingBtn").addEventListener("click", manualSwing);
  // tap the status chip to show/hide the diagnostics readout
  $("#sensorStatus").addEventListener("click", () => { state.showDiag = !state.showDiag; updateDiag(); });
  $("#progressBtn").addEventListener("click", openStats);
  $("#statsBackBtn").addEventListener("click", () => { showScreen("setupScreen"); renderPlayerList(); });
  $("#goLiveBtn").addEventListener("click", () => setLive(!state.live));
  $("#markBtn").addEventListener("click", markHit);
  $("#stadium").addEventListener("click", onGameTap);
  $("#analyzeBtn").addEventListener("click", () => $("#videoFile").click());
  $("#videoFile").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) startAnalysis(f);
    e.target.value = "";   // allow re-picking the same file
  });
}
document.addEventListener("DOMContentLoaded", boot);
