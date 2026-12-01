// Dinger Lab — Vision engine (on-device computer vision)
// Watches the camera and tracks the fast-moving region (bat + hands) via
// frame-differencing. From the tracked trajectory it measures swing SPEED,
// ATTACK ANGLE (swing plane at contact), and PATH quality.
//
// Robustness is the whole game here: a real bat swing is a FAST, LOCALIZED,
// brief burst of motion. We reject:
//   - slow drifting / people milling about     (fails min-speed)
//   - the phone/tripod getting bumped          (fails "localized": whole frame moves)
//   - sensor noise on static objects           (fails register-threshold)
//   - anything before the scene has settled     (readiness gate)
// In fusion mode the mic must ALSO hear a crack at the same instant — so a
// "hit" only counts when the camera sees a swing AND the mic hears contact.

const _vclamp = (x, a, b) => Math.max(a, Math.min(b, x));

class VisionSensor {
  constructor(videoEl) {
    this.video = videoEl;
    this.cw = 128; this.ch = 96;
    this.px = this.cw * this.ch;
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.cw; this.canvas.height = this.ch;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });

    this.prev = null;
    this.buf = [];                    // recent motion frames {x,y,t,motion,frac}
    this.running = false;
    this.armed = false;
    this.ready = false;               // scene settled, hitter set
    this.calmCount = 0;
    this.swinging = false;
    this.swingFrames = [];
    this.peakMotion = 0;
    this.lastSwingAt = 0;

    // thresholds (fractions of the frame / px-per-second on the 128px frame)
    this.REGISTER_MIN = this.px * 0.02;   // motion needed to even log a centroid
    this.CALM_MAX     = this.px * 0.012;  // below this = "still" (for readiness)
    this.SWING_START  = this.px * 0.03;   // motion that begins a swing
    this.MAX_GLOBAL_FRAC = 0.5;           // > this fraction moving = camera bump, not a swing
    this.SWING_MIN_SPEED = 85;            // px/s peak — a real swing is fast
    this.SWING_MIN_TRAVEL = 20;           // px path length
    this.sensitivity = 1.0;

    this.onSwing = null;   // cb(kinematics) — vision-trigger mode (fires at contact)
    this.onPath = null;    // cb(buf, cw, ch) — per-frame tracking overlay
    this.onReady = null;   // cb(bool) — readiness changed
    this._raf = null;
  }

  start() { this.running = true; this._loop(); }
  arm() { this.armed = true; }
  disarm() { this.armed = false; this.swinging = false; this.swingFrames = []; this.peakMotion = 0; }
  stop() { this.running = false; if (this._raf) cancelAnimationFrame(this._raf); }

  _loop() {
    if (!this.running) return;
    this._process();
    this._raf = requestAnimationFrame(() => this._loop());
  }

  _setReady(v) {
    if (v !== this.ready) { this.ready = v; if (this.onReady) this.onReady(v); }
  }

  _process() {
    const v = this.video;
    if (!v || v.readyState < 2) return;
    const { cw, ch, ctx } = this;
    try { ctx.drawImage(v, 0, 0, cw, ch); } catch { return; }
    let img;
    try { img = ctx.getImageData(0, 0, cw, ch); } catch { return; }
    const d = img.data;
    const gray = new Uint8ClampedArray(this.px);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      gray[p] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    }
    const t = performance.now();
    if (this.prev) {
      let count = 0, sx = 0, sy = 0;
      for (let p = 0; p < gray.length; p++) {
        if (Math.abs(gray[p] - this.prev[p]) > 25) { count++; sx += p % cw; sy += (p / cw) | 0; }
      }
      const frac = count / this.px;

      // readiness: scene must be still for ~0.5s before we accept a swing
      if (count < this.CALM_MAX) this.calmCount++; else this.calmCount = 0;
      this._setReady(this.calmCount > 18);

      if (count > this.REGISTER_MIN) {
        this.buf.push({ x: sx / count, y: sy / count, t, motion: count, frac });
        if (this.buf.length > 50) this.buf.shift();
        if (this.onPath) this.onPath(this.buf, cw, ch);
        this._detect(count, t);
      } else if (this.calmCount > 8 && this.buf.length) {
        // scene quiet → clear the stale path so it doesn't linger on noise
        this.buf = [];
        if (this.onPath) this.onPath(this.buf, cw, ch);
      }
    }
    this.prev = gray;
  }

  _detect(count, t) {
    if (!this.armed || !this.ready) return;
    const startThr = this.SWING_START / this.sensitivity;
    if (!this.swinging) {
      if (count > startThr) { this.swinging = true; this.swingFrames = []; this.peakMotion = 0; }
      else return;
    }
    this.swingFrames.push(this.buf[this.buf.length - 1]);
    if (count > this.peakMotion) this.peakMotion = count;
    const ended = (count < this.peakMotion * 0.45 && this.swingFrames.length > 4) || this.swingFrames.length > 45;
    if (ended && t - this.lastSwingAt > 700) {
      const k = this._kinematics(this.swingFrames, this.peakMotion);
      this.disarm();
      if (k) { this.lastSwingAt = t; if (this.onSwing) this.onSwing(k); }
    }
  }

  // Derive & VALIDATE swing metrics. Returns null if the motion isn't a real swing.
  _kinematics(frames, peakMotion) {
    const f = frames;
    if (!f || f.length < 4) return null;

    // reject camera bumps / global motion: a swing is localized
    const maxFrac = f.reduce((m, p) => Math.max(m, p.frac || 0), 0);
    if (maxFrac > this.MAX_GLOBAL_FRAC) return null;

    let bestSpeed = 0, bestFrame = null, travel = 0;
    for (let i = 1; i < f.length; i++) {
      const dt = (f[i].t - f[i - 1].t) / 1000 || 0.016;
      const dx = f[i].x - f[i - 1].x, dy = f[i].y - f[i - 1].y;
      const seg = Math.hypot(dx, dy);
      travel += seg;
      const sp = seg / dt;
      if (sp > bestSpeed) { bestSpeed = sp; bestFrame = { dx, dy }; }
    }
    if (!bestFrame) return null;
    if (bestSpeed < this.SWING_MIN_SPEED) return null;   // too slow to be a swing
    if (travel < this.SWING_MIN_TRAVEL) return null;      // jitter, not a swing path

    const attack = Math.atan2(-bestFrame.dy, Math.abs(bestFrame.dx)) * 180 / Math.PI;
    const speedNorm = _vclamp(bestSpeed / 170, 0, 1);
    const quality = _vclamp(0.4 + (peakMotion / (this.SWING_START * 4)) * 0.6, 0.4, 1.0);
    return {
      speedPxs: bestSpeed,
      speedNorm,
      attackAngleDeg: _vclamp(attack, -25, 60),
      quality,
      dirX: Math.sign(bestFrame.dx),
      path: f.slice(),
    };
  }

  // FUSION: called the instant the mic hears a crack. Returns swing kinematics
  // ONLY if the camera also just saw a genuine swing — otherwise null (ignore).
  snapshotIfSwing() {
    if (!this.ready) return null;
    const f = this.buf.slice(-18);
    const peak = f.reduce((m, p) => Math.max(m, p.motion), 1);
    return this._kinematics(f, peak);
  }
}
