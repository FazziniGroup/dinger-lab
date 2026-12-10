// Dinger Lab — Camera + mic "swing sensor"
// The camera gives the kids a live mirror so they frame up on the tee.
// The mic listens for the sharp transient of bat-on-ball contact; the peak
// loudness of that crack becomes our contact-quality signal.

class SwingSensor {
  constructor() {
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.data = null;
    this.running = false;
    this.armed = false;
    this.ambient = 0.02;       // running noise floor
    this.lastHitAt = 0;
    this.onContact = null;     // callback(peak 0..1, info {netMs})
    this.onLevel = null;       // callback(level 0..1) for the VU meter
    this.listenNet = false;    // tee-into-net: time the crack → net-thud gap
    this.netWindowMs = 900;    // max plausible crack→thud gap (slow soft hit, far net)
    this.netMinMs = 60;        // ignore the bat's own ring right after contact
    this._pending = null;      // { t, peak } crack awaiting its thud
    this._raf = null;
  }

  async start(videoEl) {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    if (videoEl) {
      videoEl.srcObject = this.stream;
      videoEl.muted = true;
      videoEl.setAttribute("playsinline", "");
      await videoEl.play().catch(() => {});
    }
    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.audioCtx.createMediaStreamSource(this.stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.data = new Float32Array(this.analyser.fftSize);
    src.connect(this.analyser);
    this.running = true;
    this._loop();
    return true;
  }

  // Only register cracks while "armed" (between pitches), to avoid chatter.
  arm() { this.armed = true; }
  disarm() { this.armed = false; this._pending = null; }

  _loop() {
    if (!this.running) return;
    this.analyser.getFloatTimeDomainData(this.data);
    let peak = 0, sum = 0;
    for (let i = 0; i < this.data.length; i++) {
      const a = Math.abs(this.data[i]);
      if (a > peak) peak = a;
      sum += a;
    }
    const level = sum / this.data.length;
    // slow-moving ambient floor
    this.ambient = this.ambient * 0.995 + level * 0.005;
    if (this.onLevel) this.onLevel(Math.min(1, peak));

    const now = performance.now();
    const crackThr = Math.max(0.18, this.ambient * 6);
    const thudThr = Math.max(0.10, this.ambient * 3.5);  // net thud is softer

    if (this.listenNet && this._pending) {
      // Heard the crack — now waiting for the ball to hit the net.
      const dt = now - this._pending.t;
      if (dt >= this.netMinMs && peak > thudThr) {
        const crack = this._pending; this._pending = null;
        this.lastHitAt = now; this.disarm();
        if (this.onContact) this.onContact(crack.peak, { netMs: dt });
      } else if (dt > this.netWindowMs) {
        // no thud detected → fire anyway, unmeasured
        const crack = this._pending; this._pending = null;
        this.lastHitAt = now; this.disarm();
        if (this.onContact) this.onContact(crack.peak, { netMs: null });
      }
    } else if (this.armed && peak > crackThr && now - this.lastHitAt > 600) {
      if (this.listenNet) {
        this._pending = { t: now, peak: Math.min(1, peak) };   // start timing
      } else {
        this.lastHitAt = now; this.disarm();
        if (this.onContact) this.onContact(Math.min(1, peak), { netMs: null });
      }
    }
    this._raf = requestAnimationFrame(() => this._loop());
  }

  stop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.audioCtx) this.audioCtx.close().catch(() => {});
    this.stream = null;
  }
}
