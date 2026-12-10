// Dinger Lab — Camera + mic "swing sensor"
// The camera gives the kids a live mirror so they frame up on the tee.
// The mic listens for the sharp transient of bat-on-ball contact; in a
// tee-into-net setup it ALSO times the ball's "thud" into the net so we can
// measure real exit velocity from the known net distance.
//
// Timing runs on an AudioWorklet (sample-accurate, ~20µs) when the browser
// supports it, falling back to an AnalyserNode + rAF loop (~16ms) otherwise.

class SwingSensor {
  constructor() {
    this.stream = null;
    this.audioCtx = null;
    this.node = null;          // AudioWorkletNode (preferred)
    this.analyser = null;      // fallback path
    this.data = null;
    this.running = false;
    this.armed = false;
    this.useWorklet = false;

    this.ambient = 0.02;       // running noise floor (fallback path)
    this.lastHitAt = 0;        // debounce, in AudioContext seconds
    this.onContact = null;     // callback(peak 0..1, info {netMs})
    this.onLevel = null;       // callback(level 0..1) for the VU meter

    // tee-into-net: time crack → net-thud
    this.listenNet = false;
    this.netWindowMs = 900;    // max plausible crack→thud gap
    this.netMinMs = 60;        // ignore the bat's own ring right after contact
    this.crackMin = 0.18;      // a crack must be at least this loud to start timing
    this.thudMin = 0.07;       // the net thud can be softer

    this._pending = null;      // { t, peak } crack awaiting its thud
    this._netTimer = null;
    this._raf = null;
  }

  async start(videoEl) {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,   // these DSP stages smear the transient we
        noiseSuppression: false,   // need — keep them OFF for sharp onsets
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
    if (this.audioCtx.state === "suspended") { try { await this.audioCtx.resume(); } catch {} }
    const src = this.audioCtx.createMediaStreamSource(this.stream);
    this.running = true;

    // Preferred: sample-accurate onset detection on the audio thread.
    try {
      if (!this.audioCtx.audioWorklet) throw new Error("no audioWorklet");
      await this.audioCtx.audioWorklet.addModule("js/onset-worklet.js");
      this.node = new AudioWorkletNode(this.audioCtx, "onset-detector", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      });
      this.node.port.onmessage = (e) => this._onMessage(e.data);
      // keep the node "pulled" by the graph; it outputs silence, so route it
      // through a zero gain to the destination (no feedback, no sound).
      const mute = this.audioCtx.createGain(); mute.gain.value = 0;
      src.connect(this.node); this.node.connect(mute); mute.connect(this.audioCtx.destination);
      this.useWorklet = true;
    } catch (err) {
      this._startFallback(src);
    }
    return true;
  }

  // Only register cracks while "armed" (between swings), to avoid chatter.
  arm() { this.armed = true; }
  disarm() {
    this.armed = false;
    this._pending = null;
    if (this._netTimer) { clearTimeout(this._netTimer); this._netTimer = null; }
  }

  _now() { return this.audioCtx ? this.audioCtx.currentTime : performance.now() / 1000; }

  /* ---------------- Worklet path ---------------- */
  _onMessage(m) {
    if (m.type === "level") {
      if (this.onLevel) this.onLevel(m.level);
    } else if (m.type === "onset") {
      this._onOnset(m.t, m.strength);
    }
  }

  _onOnset(t, strength) {
    if (!this.running) return;

    if (this.listenNet && this._pending) {
      // We heard the crack; is this the net thud?
      const dt = (t - this._pending.t) * 1000;
      if (strength >= this.thudMin && dt >= this.netMinMs && dt <= this.netWindowMs) {
        const crack = this._pending; this._pending = null;
        if (this._netTimer) { clearTimeout(this._netTimer); this._netTimer = null; }
        this.lastHitAt = t; this.disarm();
        if (this.onContact) this.onContact(crack.peak, { netMs: dt });
      }
      // earlier/softer onsets (bat ring) are ignored; the timer below is the
      // safety net if the thud is never heard.
      return;
    }

    if (!this.armed) return;
    if (t - this.lastHitAt < 0.6) return;        // debounce one swing
    if (strength < this.crackMin) return;         // not a real crack

    if (this.listenNet) {
      this._pending = { t, peak: strength };
      this._netTimer = setTimeout(() => {
        if (!this._pending) return;
        const crack = this._pending; this._pending = null; this._netTimer = null;
        this.lastHitAt = this._now(); this.disarm();
        if (this.onContact) this.onContact(crack.peak, { netMs: null });  // no thud heard
      }, this.netWindowMs + 60);
    } else {
      this.lastHitAt = t; this.disarm();
      if (this.onContact) this.onContact(strength, { netMs: null });
    }
  }

  /* ---------------- Fallback path (AnalyserNode + rAF) ---------------- */
  _startFallback(src) {
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.data = new Float32Array(this.analyser.fftSize);
    src.connect(this.analyser);
    this.useWorklet = false;
    this._loop();
  }

  _loop() {
    if (!this.running || this.useWorklet) return;
    this.analyser.getFloatTimeDomainData(this.data);
    let peak = 0;
    for (let i = 0; i < this.data.length; i++) {
      const a = Math.abs(this.data[i]);
      if (a > peak) peak = a;
    }
    this.ambient = this.ambient * 0.995 + (peak / 8) * 0.005;
    if (this.onLevel) this.onLevel(Math.min(1, peak));
    // Reuse the exact same onset handling as the worklet, in context seconds.
    if (peak > Math.max(this.absFloorFb || 0.07, this.ambient * 4.5)) {
      this._onOnset(this._now(), Math.min(1, peak));
    }
    this._raf = requestAnimationFrame(() => this._loop());
  }

  stop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this._netTimer) { clearTimeout(this._netTimer); this._netTimer = null; }
    try { if (this.node) this.node.disconnect(); } catch {}
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.audioCtx) this.audioCtx.close().catch(() => {});
    this.stream = null;
  }
}
