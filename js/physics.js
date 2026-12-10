// Dinger Lab — Ball-flight physics
// Numerical integration of a baseball's trajectory with aerodynamic drag
// and Magnus lift (backspin). Calibrated so ~100 mph exit velo at ~28°
// carries ~400 ft, matching real HitTrax/Statcast feel.

const BALL = {
  mass: 0.145,      // kg
  radius: 0.0366,   // m (baseball ~2.9" circumference diameter 0.0732m)
  get area() { return Math.PI * this.radius * this.radius; },
};

const RHO = 1.225;  // air density at sea level (kg/m^3)
const G = 9.81;     // gravity (m/s^2)
const MPH_TO_MS = 0.44704;
const M_TO_FT = 3.28084;

// Convert a trajectory computed in SI units into feet for rendering/scoring.
function simulateHit({ exitVeloMph, launchAngleDeg, sprayAngleDeg, airDensityFactor = 1, ball = null }) {
  const v0 = exitVeloMph * MPH_TO_MS;
  const la = launchAngleDeg * Math.PI / 180;

  // Ball properties (mass/size/drag) — default to a regulation baseball.
  const mass = (ball && ball.massKg) || BALL.mass;
  const radius = (ball && ball.radiusM) || BALL.radius;
  const area = Math.PI * radius * radius;
  const dragMult = (ball && ball.dragMult) || 1;

  // Backspin scales with how "under" the ball the barrel gets. More loft →
  // more backspin → more lift. Clamp to a believable range.
  const spinFactor = Math.max(0, Math.min(1, (launchAngleDeg + 5) / 45));
  const Cl = 0.13 + 0.20 * spinFactor;   // lift coefficient
  const Cd = 0.355 * dragMult;            // drag coefficient (ball-dependent)
  const rho = RHO * airDensityFactor;

  let vx = v0 * Math.cos(la);  // horizontal (toward outfield), m/s
  let vy = v0 * Math.sin(la);  // vertical, m/s
  let x = 0, y = 1.0;          // start ~1m off the tee
  const dt = 0.004;
  let t = 0;
  let maxHeight = y;

  const traj = [{ d: 0, h: y * M_TO_FT, t: 0 }];
  // safety cap
  while (y > 0 && t < 15) {
    const v = Math.hypot(vx, vy);
    const qd = 0.5 * rho * Cd * area * v / mass; // drag accel / v
    const ql = 0.5 * rho * Cl * area * v / mass; // lift accel / v

    // Drag opposes velocity; Magnus lift acts perpendicular (upward for backspin)
    const ax = -qd * vx - ql * vy;
    const ay = -qd * vy + ql * vx - G;

    vx += ax * dt;
    vy += ay * dt;
    x += vx * dt;
    y += vy * dt;
    t += dt;
    if (y > maxHeight) maxHeight = y;
    traj.push({ d: x * M_TO_FT, h: Math.max(0, y) * M_TO_FT, t });
  }

  const carryFt = x * M_TO_FT;
  return {
    carryFt,
    maxHeightFt: maxHeight * M_TO_FT,
    hangTime: t,
    sprayAngleDeg,
    launchAngleDeg,
    exitVeloMph,
    traj, // array of {d (ft along spray), h (ft), t}
  };
}

// Convert a flight + spray angle into 3D world points (feet).
//   X = toward center field, Z = lateral (right +), Y = height
function toWorldPoints(hit) {
  const phi = hit.sprayAngleDeg * Math.PI / 180;
  const cos = Math.cos(phi), sin = Math.sin(phi);
  return hit.traj.map(p => ({
    x: p.d * cos,
    z: p.d * sin,
    y: p.h,
    t: p.t,
  }));
}

// Measure exit velocity acoustically: the ball leaves the bat (crack) and hits
// the net (thud) after travelling a known distance. Average speed = D / Δt.
// Over a short tee-into-net distance the ball barely slows, but we add a small
// drag correction so the number reads as the AT-CONTACT exit velo (what a
// Garmin/HitTrax reports), not the slightly-lower average.
//   netFt: distance to net (ft),  dtMs: crack→thud gap (ms)
const C_SOUND = 346;   // m/s (~75°F Florida); temperature effect here is <0.1 mph
const DRAG_K = 0.006;  // baseball velocity-decay constant (1/m)

function exitVeloFromNet(netFt, dtMs) {
  if (!netFt || !dtMs || dtMs <= 0) return null;
  const dMeters = netFt / M_TO_FT;
  // The mic hears the thud AFTER sound travels back the distance D — subtract it.
  // (Mandatory: it's ~9% of a 15ft flight; skipping it reads ~6-9 mph low.)
  const tFlight = (dtMs / 1000) - dMeters / C_SOUND;
  if (tFlight <= 0.01) return null;                 // implausibly fast → reject
  const avgMs = dMeters / tFlight;                  // average flight speed (m/s)
  // Ball decelerates in flight, so the AT-CONTACT exit velo is a touch higher
  // than the measured average. Correct with the short-distance drag model.
  const exitMs = avgMs * (1 + DRAG_K * dMeters / 2);
  const exitMph = exitMs / MPH_TO_MS;
  if (exitMph < 10 || exitMph > 125) return null;   // not a believable batted ball
  return exitMph;
}

// Grade the quality of contact from exit velo relative to the player's ceiling.
function gradeContact(exitVeloMph, maxExitVeloMph) {
  const pct = exitVeloMph / maxExitVeloMph;
  if (pct >= 0.95) return { label: "BARRELED", cls: "barreled", stars: 5 };
  if (pct >= 0.85) return { label: "CRUSHED",  cls: "crushed",  stars: 4 };
  if (pct >= 0.72) return { label: "SOLID",    cls: "solid",    stars: 3 };
  if (pct >= 0.55) return { label: "KNOCK",    cls: "knock",    stars: 2 };
  return { label: "WEAK", cls: "weak", stars: 1 };
}
