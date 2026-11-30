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
    this.onContact = null;     // callback(peak 0..1)
    this.onLevel = null;       // callback(level 0..1) for the VU meter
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
  disarm() { this.armed = false; }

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
    const threshold = Math.max(0.18, this.ambient * 6);
    if (this.armed && peak > threshold && now - this.lastHitAt > 600) {
      this.lastHitAt = now;
      this.disarm();
      if (this.onContact) this.onContact(Math.min(1, peak));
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
