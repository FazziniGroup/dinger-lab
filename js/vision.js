// Dinger Lab — Vision engine (on-device computer vision)
// Watches the camera and tracks the fast-moving region (bat + hands) via
// frame-differencing. From the tracked trajectory it measures swing SPEED,
// ATTACK ANGLE (swing plane at contact), and PATH quality, and detects the
// moment of contact. No cloud, no model download — runs offline in the browser.

const _vclamp = (x, a, b) => Math.max(a, Math.min(b, x));

class VisionSensor {
  constructor(videoEl) {
    this.video = videoEl;
    this.cw = 128; this.ch = 96;               // downscaled analysis resolution
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.cw; this.canvas.height = this.ch;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });

    this.prev = null;                          // previous grayscale frame
    this.buf = [];                             // recent motion centroids {x,y,t,motion}
    this.running = false;
    this.armed = false;
    this.swinging = false;
    this.swingFrames = [];
    this.peakMotion = 0;
    this.lastSwingAt = 0;

    // tunables
    this.SPEED_REF = 170;    // px/s (on 128-wide frame) that counts as a "full" swing
    this.MOTION_START = 130; // moving-pixel count that begins a swing
    this.sensitivity = 1.0;

    this.onSwing = null;     // cb(kinematics) — fired at contact (vision-trigger mode)
    this.onPath = null;      // cb(buf, cw, ch) — per-frame, for the tracking overlay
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

  _process() {
    const v = this.video;
    if (!v || v.readyState < 2) return;
    const { cw, ch, ctx } = this;
    try { ctx.drawImage(v, 0, 0, cw, ch); } catch { return; }
    let img;
    try { img = ctx.getImageData(0, 0, cw, ch); } catch { return; } // not secure/ready
    const d = img.data;
    const gray = new Uint8ClampedArray(cw * ch);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      gray[p] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    }
    const t = performance.now();
    if (this.prev) {
      let count = 0, sx = 0, sy = 0;
      const thr = 25;
      for (let p = 0; p < gray.length; p++) {
        if (Math.abs(gray[p] - this.prev[p]) > thr) {
          count++; sx += p % cw; sy += (p / cw) | 0;
        }
      }
      if (count > 8) {
        this.buf.push({ x: sx / count, y: sy / count, t, motion: count });
        if (this.buf.length > 50) this.buf.shift();
        if (this.onPath) this.onPath(this.buf, cw, ch);
        this._detect(count, t);
      }
    }
    this.prev = gray;
  }

  _detect(count, t) {
    if (!this.armed) return;
    const startThr = this.MOTION_START / this.sensitivity;
    if (!this.swinging) {
      if (count > startThr) { this.swinging = true; this.swingFrames = []; this.peakMotion = 0; }
      else return;
    }
    this.swingFrames.push(this.buf[this.buf.length - 1]);
    if (count > this.peakMotion) this.peakMotion = count;
    const ended = (count < this.peakMotion * 0.45 && this.swingFrames.length > 4) || this.swingFrames.length > 45;
    if (ended && t - this.lastSwingAt > 700) {
      this.lastSwingAt = t;
      const k = this._kinematics(this.swingFrames, this.peakMotion);
      this.disarm();
      if (k && this.onSwing) this.onSwing(k);
    }
  }

  // Derive swing metrics from a set of tracked frames.
  _kinematics(frames, peakMotion) {
    const f = frames;
    if (!f || f.length < 4) return null;
    let bestSpeed = 0, best = 1, bestFrame = null;
    for (let i = 1; i < f.length; i++) {
      const dt = (f[i].t - f[i - 1].t) / 1000 || 0.016;
      const dx = f[i].x - f[i - 1].x, dy = f[i].y - f[i - 1].y;
      const sp = Math.hypot(dx, dy) / dt;
      if (sp > bestSpeed) { bestSpeed = sp; best = i; bestFrame = { dx, dy }; }
    }
    if (!bestFrame) return null;
    // attack angle: upward motion (image y decreases up) is positive loft
    const attack = Math.atan2(-bestFrame.dy, Math.abs(bestFrame.dx)) * 180 / Math.PI;
    const speedNorm = _vclamp(bestSpeed / this.SPEED_REF, 0, 1);
    const quality = _vclamp(0.4 + (peakMotion / (this.MOTION_START * 4)) * 0.6, 0.4, 1.0);
    return {
      speedPxs: bestSpeed,
      speedNorm,
      attackAngleDeg: _vclamp(attack, -25, 60),
      quality,
      dirX: Math.sign(bestFrame.dx),
      path: f.slice(),
    };
  }

  // For fusion mode: read kinematics from the most recent buffered motion
  // (used when the MIC is the trigger and vision supplies the "how").
  snapshot() {
    const f = this.buf.slice(-18);
    const peak = f.reduce((m, p) => Math.max(m, p.motion), 1);
    return this._kinematics(f, peak);
  }
}
