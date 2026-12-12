// Dinger Lab — Pose engine (TensorFlow.js MoveNet, on-device).
// Tracks the batter's 17 body joints in real time (~30-50fps on a phone),
// which is far more reliable than detecting a motion-blurred bat. From the
// dominant WRIST we derive a bat-speed proxy, the swing path, and the ATTACK
// ANGLE (the swing-plane tilt at contact) that drives launch angle.
//
// Honest limit (per research): a phone's 30-60fps undersamples a 70-90mph bat,
// so wrist speed is a RELATIVE/form signal and a good attack-angle estimate —
// not an absolute mph. We use it for the overlay + launch angle, and let the
// acoustic net-timing own the exit-velo number.

// MoveNet (COCO-17) skeleton edges.
const POSE_EDGES = [
  [0,1],[0,2],[1,3],[2,4],[0,5],[0,6],[5,7],[7,9],[6,8],[8,10],
  [5,6],[5,11],[6,12],[11,12],[11,13],[13,15],[12,14],[14,16],
];
const KP = { lwrist: 9, rwrist: 10, lshoulder: 5, rshoulder: 6 };

class PoseSensor {
  constructor(videoEl) {
    this.video = videoEl;
    this.detector = null;
    this.running = false;
    this.loaded = false;
    this.interval = 45;          // ms between inferences
    this._busy = false;
    this._lastRun = 0;
    this._raf = null;
    this.wristPath = [];         // [{x,y,t}] dominant-wrist history (video px)
    this.onPose = null;          // cb({keypoints, box, wristPath})
    this.onStatus = null;        // cb(string)
    // visual swing detection (fires a hit from the SWING — no mic needed)
    this.onSwing = null;         // cb(kinematics)
    this.armed = false;          // only detect when the user is "live"
    this.lastSwingAt = 0;
    this._swinging = false;
    this._peak = 0;
    this.swingStart = 0.9;       // wrist speed (video-widths/sec) that begins a swing
  }

  async load() {
    if (typeof poseDetection === "undefined") {
      if (this.onStatus) this.onStatus("⚠️ Pose model unavailable — using sound");
      return false;
    }
    try {
      if (this.onStatus) this.onStatus("🤖 Loading pose AI…");
      this.detector = await poseDetection.createDetector(
        poseDetection.SupportedModels.MoveNet,
        { modelType: poseDetection.movenet.modelType.SINGLEPOSE_LIGHTNING }
      );
      this.loaded = true;
      return true;
    } catch (e) {
      if (this.onStatus) this.onStatus("⚠️ Pose AI failed — using sound");
      return false;
    }
  }

  start() { this.running = true; this._loop(); }
  stop() { this.running = false; if (this._raf) cancelAnimationFrame(this._raf); }

  _loop() {
    if (!this.running) return;
    this._raf = requestAnimationFrame(() => this._loop());
    const now = performance.now();
    if (this._busy || !this.detector) return;
    if (now - this._lastRun < this.interval) return;
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    this._lastRun = now;
    this._busy = true;
    this.detector.estimatePoses(v, { maxPoses: 1, flipHorizontal: false })
      .then(poses => this._ingest(poses, performance.now()))
      .catch(() => {})
      .finally(() => { this._busy = false; });
  }

  _ingest(poses, t) {
    if (!poses || !poses.length) { return; }
    const kps = poses[0].keypoints;
    // bounding box from confident joints → the "batter" outline
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, any = false;
    for (const k of kps) {
      if ((k.score || 0) < 0.3) continue;
      any = true;
      if (k.x < minX) minX = k.x; if (k.x > maxX) maxX = k.x;
      if (k.y < minY) minY = k.y; if (k.y > maxY) maxY = k.y;
    }
    const box = any ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;

    // dominant wrist = the one moving fastest (the lead hand drives the barrel)
    const lw = kps[KP.lwrist], rw = kps[KP.rwrist];
    const wrist = this._pickWrist(lw, rw);
    if (wrist) {
      this.wristPath.push({ x: wrist.x, y: wrist.y, t });
      while (this.wristPath.length && t - this.wristPath[0].t > 900) this.wristPath.shift();
      if (this.armed) this._detectSwing(t);
    }
    if (this.onPose) this.onPose({ keypoints: kps, box, wristPath: this.wristPath });
  }

  // Fire a hit from the SWING itself (fast wrist through the zone) — no mic needed.
  _detectSwing(t) {
    const n = this.wristPath.length;
    if (n < 2) return;
    const a = this.wristPath[n - 2], b = this.wristPath[n - 1];
    const dt = (b.t - a.t) / 1000 || 0.03;
    const vw = this.video.videoWidth || 1280;
    const spn = (Math.hypot(b.x - a.x, b.y - a.y) / dt) / vw;  // video-widths / sec
    if (!this._swinging) {
      if (spn > this.swingStart) { this._swinging = true; this._peak = spn; }
    } else if (spn > this._peak) {
      this._peak = spn;
    } else if (spn < this._peak * 0.45) {
      // speed collapsed after a fast pass → swing completed (≈ contact)
      this._swinging = false;
      if (this._peak > this.swingStart && t - this.lastSwingAt > 1100) {
        this.lastSwingAt = t;
        const k = this.snapshot();
        if (k && this.onSwing) this.onSwing(k);
      }
    }
  }

  _pickWrist(lw, rw) {
    const lok = lw && (lw.score || 0) > 0.3, rok = rw && (rw.score || 0) > 0.3;
    if (lok && rok) {
      // whichever is closest to the last tracked point keeps continuity;
      // early on just take the higher-confidence one.
      const last = this.wristPath[this.wristPath.length - 1];
      if (last) {
        const dl = Math.hypot(lw.x - last.x, lw.y - last.y);
        const dr = Math.hypot(rw.x - last.x, rw.y - last.y);
        return dl <= dr ? lw : rw;
      }
      return lw.score >= rw.score ? lw : rw;
    }
    return lok ? lw : (rok ? rw : null);
  }

  // Snapshot swing kinematics from the recent wrist path (called at contact).
  // Returns { attackAngleDeg, speedNorm, quality } or null.
  snapshot() {
    const f = this.wristPath.slice(-12);
    if (f.length < 4) return null;
    const vw = this.video.videoWidth || 1280;
    let bestSpeed = 0, bestSeg = null, travel = 0;
    for (let i = 1; i < f.length; i++) {
      const dt = (f[i].t - f[i - 1].t) / 1000 || 0.03;
      const dx = f[i].x - f[i - 1].x, dy = f[i].y - f[i - 1].y;
      const seg = Math.hypot(dx, dy);
      travel += seg;
      const sp = seg / dt;
      if (sp > bestSpeed) { bestSpeed = sp; bestSeg = { dx, dy }; }
    }
    if (!bestSeg) return null;
    const attack = Math.atan2(-bestSeg.dy, Math.abs(bestSeg.dx)) * 180 / Math.PI;
    const speedNorm = Math.max(0, Math.min(1, (bestSpeed / vw) / 3));   // widths/sec → 0..1
    const travelNorm = Math.max(0, Math.min(1, (travel / vw) / 0.8));
    const quality = Math.max(0.4, Math.min(1, 0.4 + travelNorm * 0.6));
    return { attackAngleDeg: Math.max(-25, Math.min(55, attack)), speedNorm, quality };
  }
}
