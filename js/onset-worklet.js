// Dinger Lab — AudioWorklet onset detector (runs on the dedicated audio thread).
// Inspects EVERY sample (48kHz → 20.8µs resolution) for the sharp rising edge
// of a transient — the bat "crack" and the net "thud". Posts each onset with a
// sample-accurate timestamp on the AudioContext clock, so the main thread can
// time the crack→thud gap to <0.1 mph of exit-velo error (vs ~7.6 mph when the
// old code polled at requestAnimationFrame's ~16ms).

class OnsetDetector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ambient = 0.005;        // slow noise-floor estimate
    this.lastOnsetFrame = -1e12; // for refractory gating
    this.levelPeak = 0;
    this.blockCount = 0;
    this.absFloor = 0.07;        // minimum |x| to even consider an onset
    this.ratio = 4.5;            // |x| must exceed ambient * ratio
    this.refractorySec = 0.012;  // ≥12ms between reported onsets
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const sr = sampleRate;
    const baseFrame = currentFrame;   // sample index of this block's first sample
    let peak = this.levelPeak;

    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      const a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      // very slow ambient floor so a loud room doesn't blind us
      this.ambient = this.ambient * 0.99995 + a * 0.00005;
      const thr = this.absFloor > this.ambient * this.ratio ? this.absFloor : this.ambient * this.ratio;
      if (a > thr) {
        const frame = baseFrame + i;
        if ((frame - this.lastOnsetFrame) / sr > this.refractorySec) {
          this.lastOnsetFrame = frame;
          this.port.postMessage({ type: "onset", t: frame / sr, strength: a > 1 ? 1 : a });
        }
      }
    }

    // throttled level for the on-screen VU meter (~every 8 blocks ≈ 21ms)
    this.levelPeak = peak;
    if ((this.blockCount++ & 7) === 0) {
      this.port.postMessage({ type: "level", level: peak > 1 ? 1 : peak });
      this.levelPeak = 0;
    }
    return true;
  }
}

registerProcessor("onset-detector", OnsetDetector);
