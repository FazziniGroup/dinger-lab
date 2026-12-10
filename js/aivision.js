// Dinger Lab — AI Vision (on-device object detection via TensorFlow.js COCO-SSD).
// Recognizes and labels the BATTER (person), the BALL (sports ball) and the
// BAT (baseball bat), then tracks the bat's center frame-to-frame to draw a
// real bat path. This replaces the old motion-blur "squiggle" with actual
// object recognition.
//
// Honest limits: COCO-SSD runs ~5-10 fps on a phone and a fast-moving bat
// blurs, so the bat box lags the true barrel. Impact timing stays on the mic
// (instant). If the model can't load (offline/old phone), the app still works
// in sound/manual modes — AI is an overlay, never a gate.

class AIVision {
  constructor(videoEl) {
    this.video = videoEl;
    this.model = null;
    this.running = false;
    this.loaded = false;
    this.error = null;
    this.dets = [];            // latest detections (video-pixel coords)
    this.batPath = [];         // [{x,y,t}] bat-center history (video coords)
    this.onDetections = null;  // cb(dets, batPath)
    this.onStatus = null;      // cb(string)
    this._busy = false;
    this._lastRun = 0;
    this._raf = null;
    this.interval = 110;       // ms between detections (throttle for the phone)
  }

  async load() {
    if (typeof cocoSsd === "undefined") {
      this.error = "no-model";
      if (this.onStatus) this.onStatus("⚠️ AI model unavailable — using sound");
      return false;
    }
    try {
      if (this.onStatus) this.onStatus("🤖 Loading AI model…");
      // lite_mobilenet_v2 = smallest/fastest base, best for phones
      this.model = await cocoSsd.load({ base: "lite_mobilenet_v2" });
      this.loaded = true;
      return true;
    } catch (e) {
      this.error = "load-failed";
      if (this.onStatus) this.onStatus("⚠️ AI failed to load — using sound");
      return false;
    }
  }

  start() { this.running = true; this._loop(); }
  stop() { this.running = false; if (this._raf) cancelAnimationFrame(this._raf); }

  _loop() {
    if (!this.running) return;
    this._raf = requestAnimationFrame(() => this._loop());
    const now = performance.now();
    if (this._busy || !this.model) return;
    if (now - this._lastRun < this.interval) return;
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    this._lastRun = now;
    this._busy = true;
    this.model.detect(v, 10).then(preds => {
      this._ingest(preds, performance.now());
    }).catch(() => {}).finally(() => { this._busy = false; });
  }

  _ingest(preds, t) {
    const keep = { person: "batter", "sports ball": "ball", "baseball bat": "bat" };
    const dets = [];
    let bestBall = null, bestBat = null, bestPerson = null;
    for (const p of preds) {
      const role = keep[p.class];
      if (!role) continue;
      const [x, y, w, h] = p.bbox;
      const d = { role, score: p.score, x, y, w, h, cx: x + w / 2, cy: y + h / 2 };
      // keep only the most confident of each role
      if (role === "ball" && (!bestBall || p.score > bestBall.score)) bestBall = d;
      else if (role === "bat" && (!bestBat || p.score > bestBat.score)) bestBat = d;
      else if (role === "batter" && (!bestPerson || p.score > bestPerson.score)) bestPerson = d;
    }
    if (bestPerson) dets.push(bestPerson);
    if (bestBat) {
      dets.push(bestBat);
      this.batPath.push({ x: bestBat.cx, y: bestBat.cy, t });
      // keep ~1.2s of path
      while (this.batPath.length && t - this.batPath[0].t > 1200) this.batPath.shift();
    } else if (this.batPath.length && t - this.batPath[this.batPath.length - 1].t > 400) {
      this.batPath = []; // bat gone a while → clear stale path
    }
    if (bestBall) dets.push(bestBall);
    this.dets = dets;
    if (this.onDetections) this.onDetections(dets, this.batPath);
  }
}
