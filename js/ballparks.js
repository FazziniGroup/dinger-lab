// Dinger Lab — Ballpark dimensions
// Each park defines fence nodes by spray angle (degrees).
//   spray -45 = left-field foul line, 0 = dead center, +45 = right-field foul line
//   dist  = distance to wall (ft),  height = wall height (ft)
// Distances/heights are approximations of the real parks, tuned for fun.

const BALLPARKS = {
  truist: {
    name: "Atlanta (Truist Park)",
    emoji: "🪓",
    grass: "#2f7a30",
    dirt: "#b07a44",
    wall: "#13274f", // Braves navy
    sky: ["#6fb8ff", "#dcefff"],
    nodes: [
      { a: -45, d: 335, h: 8 },
      { a: -25, d: 385, h: 16 },
      { a: 0,   d: 400, h: 8 },
      { a: 25,  d: 375, h: 6 },
      { a: 45,  d: 325, h: 10 },
    ],
  },
  generic: {
    name: "Sandlot Classic",
    emoji: "⚾️",
    grass: "#3a7d34",
    dirt: "#b07a44",
    wall: "#1e5631",
    sky: ["#7ec8ff", "#cdecff"],
    nodes: [
      { a: -45, d: 330, h: 8 },
      { a: -25, d: 375, h: 8 },
      { a: 0,   d: 400, h: 8 },
      { a: 25,  d: 375, h: 8 },
      { a: 45,  d: 330, h: 8 },
    ],
  },
  yankee: {
    name: "The Bronx (Yankee Stadium)",
    emoji: "🗽",
    grass: "#2f6d2a",
    dirt: "#a9713f",
    wall: "#13294b",
    sky: ["#6fb8ff", "#d6ecff"],
    nodes: [
      { a: -45, d: 318, h: 8 },
      { a: -25, d: 399, h: 8 },
      { a: 0,   d: 408, h: 8 },
      { a: 20,  d: 385, h: 8 },
      { a: 45,  d: 314, h: 8 }, // short porch
    ],
  },
  fenway: {
    name: "Boston (Fenway Park)",
    emoji: "🟢",
    grass: "#2e6b2a",
    dirt: "#a9713f",
    wall: "#0a4d2e",
    sky: ["#7ec8ff", "#e8f6ff"],
    nodes: [
      { a: -45, d: 310, h: 37 }, // Green Monster
      { a: -30, d: 379, h: 37 },
      { a: 0,   d: 420, h: 17 },
      { a: 25,  d: 380, h: 5 },
      { a: 45,  d: 302, h: 3 },
    ],
  },
  wrigley: {
    name: "Chicago (Wrigley Field)",
    emoji: "🍀",
    grass: "#357a2f",
    dirt: "#ad7540",
    wall: "#14532d",
    sky: ["#78c2ff", "#dcefff"],
    nodes: [
      { a: -45, d: 355, h: 11 }, // ivy
      { a: -25, d: 368, h: 11 },
      { a: 0,   d: 400, h: 11 },
      { a: 25,  d: 368, h: 11 },
      { a: 45,  d: 353, h: 11 },
    ],
  },
  dodger: {
    name: "Los Angeles (Dodger Stadium)",
    emoji: "🌴",
    grass: "#3a7d34",
    dirt: "#b07a44",
    wall: "#0a3d91",
    sky: ["#66b6ff", "#dff0ff"],
    nodes: [
      { a: -45, d: 330, h: 8 },
      { a: -25, d: 385, h: 8 },
      { a: 0,   d: 395, h: 8 },
      { a: 25,  d: 385, h: 8 },
      { a: 45,  d: 330, h: 8 },
    ],
  },
  coors: {
    name: "Denver (Coors Field — Mile High)",
    emoji: "🏔️",
    grass: "#3f8537",
    dirt: "#b57c45",
    wall: "#5b2d8c",
    sky: ["#8fd0ff", "#eaf7ff"],
    airDensityFactor: 0.82, // thin air → ball carries farther
    nodes: [
      { a: -45, d: 347, h: 8 },
      { a: -25, d: 390, h: 8 },
      { a: 0,   d: 415, h: 8 },
      { a: 25,  d: 375, h: 14 },
      { a: 45,  d: 350, h: 8 },
    ],
  },
  oracle: {
    name: "San Francisco (Oracle Park)",
    emoji: "🌉",
    grass: "#2f7a33",
    dirt: "#a9713f",
    wall: "#b2552a",
    sky: ["#7bc3ff", "#e3f3ff"],
    nodes: [
      { a: -45, d: 339, h: 8 },
      { a: -25, d: 364, h: 8 },
      { a: 0,   d: 399, h: 8 },
      { a: 25,  d: 365, h: 24 }, // McCovey Cove wall
      { a: 45,  d: 309, h: 24 },
    ],
  },
  littleleague: {
    name: "Little League Park",
    emoji: "🧢",
    grass: "#428a3a",
    dirt: "#c08a52",
    wall: "#1f6b3b",
    sky: ["#86ccff", "#e8f6ff"],
    nodes: [
      { a: -45, d: 200, h: 4 },
      { a: -25, d: 205, h: 4 },
      { a: 0,   d: 215, h: 4 },
      { a: 25,  d: 205, h: 4 },
      { a: 45,  d: 200, h: 4 },
    ],
  },
  backyard: {
    name: "Backyard Wiffle",
    emoji: "🏡",
    grass: "#4a9a40",
    dirt: "#caa06a",
    wall: "#8a5a2b",
    sky: ["#8fd0ff", "#edf8ff"],
    nodes: [
      { a: -45, d: 95,  h: 6 },
      { a: -25, d: 110, h: 6 },
      { a: 0,   d: 120, h: 6 },
      { a: 25,  d: 110, h: 6 },
      { a: 45,  d: 95,  h: 6 },
    ],
  },
};

// Linear interpolation of the fence distance + height at any spray angle.
function fenceAt(park, sprayDeg) {
  const nodes = park.nodes;
  const a = Math.max(nodes[0].a, Math.min(nodes[nodes.length - 1].a, sprayDeg));
  for (let i = 0; i < nodes.length - 1; i++) {
    const n0 = nodes[i], n1 = nodes[i + 1];
    if (a >= n0.a && a <= n1.a) {
      const t = (a - n0.a) / (n1.a - n0.a);
      return {
        dist: n0.d + t * (n1.d - n0.d),
        height: n0.h + t * (n1.h - n0.h),
      };
    }
  }
  const last = nodes[nodes.length - 1];
  return { dist: last.d, height: last.h };
}
