// Dinger Lab — AudioWorklet onset detector (runs on the dedicated audio thread).
// Inspects EVERY sample (48kHz → 20.8µs resolution) for the sharp rising edge
// of a transient — the bat "crack" and the net "thud" — and posts each with a
// sample-accurate timestamp so the main thread can time the crack→thud gap.
//
// IMPORTANT: detection is GAIN-INDEPENDENT. Phones (esp. iOS with auto-gain
// off, or while screen-recording) hand the page very low audio levels, so a
// fixed loudness threshold misses almost every crack. Instead we flag a sample
// as an onset when it spikes to many times the rolling noise floor (SNR) — that
// works whether the crack arrives at 0.02 or 0.5.

class OnsetDetector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ambient = 0.003;        // slow noise-floor estimate
    this.fast = 0.003;           // fast ~1ms envelope (recent level)
    this.lastOnsetFrame = -1e12; // refractory gating
    this.blockPeak = 0;
    this.blockCount = 0;
    this.absFloor = 0.02;        // must be at least this loud (rejects quiet rustle)
    this.snrTrigger = 4.0;       // |x| must exceed the slow floor by this much
    this.transientRatio = 3.0;   // AND jump this far above the preceding ~1ms —
                                 // the sharp RISE is what separates a crack from
                                 // gradual movement/clothing/wind noise.
    this.refractorySec = 0.02;   // ≥20ms between reported onsets
    // allow the main thread to retune sensitivity at runtime
    this.port.onmessage = (e) => {
      const c = e.data;
      if (!c || c.type !== "config") return;
      if (c.absFloor != null) this.absFloor = c.absFloor;
      if (c.snrTrigger != null) this.snrTrigger = c.snrTrigger;
      if (c.transientRatio != null) this.transientRatio = c.transientRatio;
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const sr = sampleRate;
    const baseFrame = currentFrame;
    let peak = this.blockPeak;

    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      const a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      const prevFast = this.fast;                    // level over the preceding ~1ms
      this.ambient = this.ambient * 0.9999 + a * 0.0001;
      const amb = this.ambient < 1e-6 ? 1e-6 : this.ambient;
      // onset = loud enough AND a sharp spike vs both the slow floor and the
      // immediately-preceding level (a true transient, not a gradual sound).
      if (a > this.absFloor && a > amb * this.snrTrigger && a > prevFast * this.transientRatio) {
        const frame = baseFrame + i;
        if ((frame - this.lastOnsetFrame) / sr > this.refractorySec) {
          this.lastOnsetFrame = frame;
          this.port.postMessage({ type: "onset", t: frame / sr, snr: a / amb, a });
        }
      }
      this.fast = prevFast + (a - prevFast) * 0.02;  // ~1ms time constant
    }

    // throttled, BOOSTED level for the VU meter (~every 8 blocks ≈ 21ms) so the
    // bar actually shows activity at low input gain.
    this.blockPeak = peak;
    if ((this.blockCount++ & 7) === 0) {
      const boosted = peak * 10;
      this.port.postMessage({ type: "level", level: boosted > 1 ? 1 : boosted });
      this.blockPeak = 0;
    }
    return true;
  }
}

registerProcessor("onset-detector", OnsetDetector);
