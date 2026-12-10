// Dinger Lab — Game setup factors: environment, ball type, bat type.
// These feed the physics model so a 9-yr-old on a tee with a USA bat and a
// safety ball reads differently than a travel kid on the diamond with a
// USSSA barrel and a real baseball.

// -------- Where the hitting is happening --------
// net:true  -> ask for a distance-to-net; result shows "projected" carry.
const ENVIRONMENTS = {
  tee:       { emoji: "🏌️", name: "Off a Tee",            net: false, defaultNet: 0,  desc: "Stationary ball on a tee." },
  softtoss:  { emoji: "🙌", name: "Soft / Front Toss",    net: false, defaultNet: 0,  desc: "Underhand toss from the side or front." },
  cage:      { emoji: "🕸️", name: "Batting Cage (net)",   net: true,  defaultNet: 20, desc: "Hitting into a net — we project the carry." },
  machine:   { emoji: "🎯", name: "Pitching Machine",     net: true,  defaultNet: 25, desc: "Machine pitching, usually into a cage/net." },
  backyard:  { emoji: "🏡", name: "Backyard / Open Field", net: false, defaultNet: 0,  desc: "Open space, ball flies free." },
  live:      { emoji: "⚾", name: "Live Pitching (diamond)", net: false, defaultNet: 0, desc: "Real pitcher on a field." },
};

// -------- Ball: mass/size/drag + how hot it comes off the bat --------
//   massKg, radiusM feed the aerodynamics; dragMult scales drag; evMult is how
//   much exit velo the ball preserves (soft/foam balls come off slower).
const BALL_TYPES = {
  baseball:  { emoji: "⚾", name: "Baseball (hardball)", massKg: 0.145, radiusM: 0.0366, dragMult: 1.00, evMult: 1.00 },
  teeball:   { emoji: "🧢", name: "Tee Ball (soft core)", massKg: 0.140, radiusM: 0.0366, dragMult: 1.05, evMult: 0.95 },
  dimpled:   { emoji: "🟡", name: "Machine / Dimpled",    massKg: 0.150, radiusM: 0.0366, dragMult: 0.98, evMult: 1.00 },
  safety:    { emoji: "🔵", name: "Safety / Reduced (RIF)", massKg: 0.110, radiusM: 0.0366, dragMult: 1.10, evMult: 0.90 },
  softball:  { emoji: "🥎", name: "Softball (12\")",      massKg: 0.180, radiusM: 0.0485, dragMult: 1.08, evMult: 0.95 },
  wiffle:    { emoji: "🕳️", name: "Wiffle Ball",          massKg: 0.045, radiusM: 0.0380, dragMult: 2.20, evMult: 0.80 },
  foam:      { emoji: "☁️", name: "Foam / Plastic",       massKg: 0.030, radiusM: 0.0380, dragMult: 2.60, evMult: 0.72 },
};

// -------- Bat: the "pop" multiplier on exit velocity --------
const BAT_TYPES = {
  wood:    { emoji: "🪵", name: "Wood",                 evMult: 0.99 },
  bbcor:   { emoji: "🅱️", name: "BBCOR (-3)",           evMult: 1.00 },
  usa:     { emoji: "🇺🇸", name: "USA Youth",            evMult: 0.96 },
  usssa:   { emoji: "🔥", name: "USSSA Big Barrel",     evMult: 1.05 },
  composite:{emoji: "💫", name: "Composite / Softball",  evMult: 1.04 },
  teeball: { emoji: "🧒", name: "Tee-Ball Bat",         evMult: 0.93 },
};

const DEFAULT_GEAR = { env: "tee", netFt: 0, ball: "baseball", bat: "usssa" };
