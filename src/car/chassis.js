/**
 * APEX GP — F1 car body geometry (current-generation regulations).
 *
 * LOCAL COORDINATE FRAME (identical for every car in the game)
 *   +X = car's right,  +Y = up,  -Z = forward (three.js convention)
 *   origin = ground plane at the centre of gravity
 *   front axle z = -1.62, rear axle z = +1.98 (3.60 m wheelbase)
 *   nose tip z = -3.00, rear crash structure z = +2.45, overall width 2.00 m
 *
 * The body is authored as many small pieces and then MERGED PER MATERIAL, so a
 * complete car is ~11 draw calls (body groups + 4 wheels + DRS flap). Geometry
 * is cached in the asset registry per detail level and shared by every car that
 * uses it; only materials differ. Do not add per-frame-animated detail to the
 * merged body — attach it as a separate child (see `drsFlap`).
 *
 * LOFT WINDING (the one thing that will silently eat your geometry)
 *   `loft()` needs (ring tangent) x (row direction) to point OUT of the surface.
 *   Practical test: **the ring must appear CLOCKWISE when you look along the row
 *   direction.** Every ring builder here obeys that:
 *     rows +Z, ring in XY  -> counter-clockwise in (x, y)      [bodySection]
 *     rows +X, ring in ZY  -> counter-clockwise in (z, y)      [aerofoilProfile]
 *     rows +Y, ring in XZ  -> (cos a, -sin a) in (x, z)        [verticalLoft]
 *     rows along a path    -> [top+N, top-N, bot-N, bot+N], N = up x tangent
 *   Reverse the SECTION ORDER to see the inside of a surface — that is how the
 *   sidepod and airbox inlet throats are built.
 *
 * PUBLIC API
 *   buildChassisGeometry(detail?)  -> { buckets:Map<string,BufferGeometry>, drsFlap:BufferGeometry }
 *   createCarModel(entry, opts)    -> CarModel
 *   CarModel.group                 THREE.Group in car-local space
 *   CarModel.setDRS(0..1)
 *   CarModel.setSteer(rad), .setWheelSpin([4]), .setSuspension([4]), .setBrakeHeat(t)
 *   CarModel.anchors               { cockpitEye, chaseTarget, exhaust, nose, tail, roll, frontWing }
 */

import * as THREE from 'three';
import { assets, loft, mergeGeometries } from '../core/assets.js';
import { bodyU } from './livery.js';
import { createCarMaterials } from './materials.js';
import { buildWheelSet } from './wheels.js';

export const AXLE_FRONT_Z = -1.62;
export const AXLE_REAR_Z = 1.98;
export const WHEELBASE = AXLE_REAR_Z - AXLE_FRONT_Z;
export const TRACK_FRONT = 1.62;   // distance between front hub centres
export const TRACK_REAR = 1.56;
export const CAR_LENGTH = 5.45;
export const CAR_WIDTH = 2.0;

/** Front wing half-span; the endplate outer face sits on the 2.0 m width limit. */
const FW_HALF_SPAN = 0.985;
/** Rear wing half-span (1.05 m plane between the endplates). */
const RW_HALF_SPAN = 0.520;

/**
 * Geometry budget per detail level. `high` is the player's car (~55 k tris),
 * `low` is every AI car (~16 k tris) — the silhouette survives, the jewellery
 * does not.
 */
const DETAIL = {
  high: { ring: 32, wingN: 9, wingSteps: 15, arc: 88, radial: 12, extras: true, fences: 4, strakes: 3 },
  low: { ring: 14, wingN: 4, wingSteps: 7, arc: 26, radial: 6, extras: false, fences: 2, strakes: 0 },
};
const detailOf = (name) => DETAIL[name] ?? DETAIL.low;

const smooth = (a, b, x) => THREE.MathUtils.smoothstep(x, a, b);

// ---------------------------------------------------------------------------
// Cross-section helpers
// ---------------------------------------------------------------------------

/**
 * A closed body cross-section in the XY plane at a given z.
 *
 * Angular convention matches BODY-UV: a = 0 is +X (the section's right) and the
 * angle increases upward, so the loft's ring parameter lands on
 * v = 0 right, 0.25 top, 0.50 left, 0.75 floor — exactly what livery.js paints.
 *
 * `nTop`/`nBot` are superellipse exponents (2 = ellipse, 5 = nearly flat top).
 * `waist` pinches the lower half inward, which is what makes a sidepod undercut.
 * `openHW`/`openDepth` sink a concave channel into the top of the section: x
 * stays monotonic across the roof, so the ring is still correctly wound, and
 * the tub gets a REAL cockpit opening instead of a lid with a box on it.
 */
function bodySection(count, o) {
  const {
    z, x = 0, hw, yTop, yBot, nTop = 3.4, nBot = 3.0,
    waist = 1, waistPow = 1.8, openHW = 0, openDepth = 0,
  } = o;
  const cy = (yTop + yBot) * 0.5;
  const hh = (yTop - yBot) * 0.5;
  const pts = [];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const n = sa >= 0 ? nTop : nBot;
    let px = Math.sign(ca) * Math.pow(Math.abs(ca), 2 / n) * hw;
    let py = Math.sign(sa) * Math.pow(Math.abs(sa), 2 / n) * hh;
    if (sa < 0 && waist < 1) px *= 1 - (1 - waist) * Math.pow(-sa, waistPow);
    if (sa > 0 && openHW > 0) {
      const t = Math.abs(px) / openHW;
      if (t < 1) py -= openDepth * Math.pow(1 - t * t, 0.55);
    }
    pts.push(new THREE.Vector3(x + px, cy + py, z));
  }
  return pts;
}

const STATION_KEYS = ['z', 'x', 'hw', 'yTop', 'yBot', 'nTop', 'nBot', 'waist', 'openHW', 'openDepth'];

/** Linearly interpolate a station list at an arbitrary z (used for shutlines). */
function stationAt(list, z) {
  let i = 0;
  while (i < list.length - 2 && list[i + 1].z < z) i++;
  const a = list[i], b = list[i + 1];
  const t = THREE.MathUtils.clamp((z - a.z) / (b.z - a.z || 1), 0, 1);
  const out = {};
  for (const k of STATION_KEYS) {
    const av = a[k], bv = b[k];
    if (av === undefined && bv === undefined) continue;
    out[k] = THREE.MathUtils.lerp(av ?? bv, bv ?? av, t);
  }
  return out;
}

/** Push every point of a section outward from its centroid. */
function expandRing(pts, d) {
  const c = new THREE.Vector3();
  for (const p of pts) c.add(p);
  c.divideScalar(pts.length);
  return pts.map((p) => {
    const dx = p.x - c.x, dy = p.y - c.y;
    const l = Math.hypot(dx, dy) || 1;
    return new THREE.Vector3(p.x + (dx / l) * d, p.y + (dy / l) * d, p.z);
  });
}

/**
 * A narrow raised band around a body at `z` — reads as a panel shutline once it
 * is drawn in matte carbon against gloss paint.
 */
function shutline(stations, z, ring, { halfLen = 0.008, grow = 0.004 } = {}) {
  const a = bodySection(ring, { ...stationAt(stations, z - halfLen), z: z - halfLen });
  const b = bodySection(ring, { ...stationAt(stations, z + halfLen), z: z + halfLen });
  return loft([expandRing(a, grow), expandRing(b, grow)], { closed: true, caps: false });
}

/** Re-unwrap a lofted body part into BODY-UV space (u = nose->tail, v = around). */
function bodyUV(g) {
  const uv = g.getAttribute('uv');
  const pos = g.getAttribute('position');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, bodyU(pos.getZ(i)), uv.getX(i));
  uv.needsUpdate = true;
  return g;
}

/** Loft a station list into a closed body shell. */
function bodyLoft(stations, ring, { caps = true, reverse = false } = {}) {
  const sections = stations.map((s) => bodySection(ring, s));
  if (reverse) sections.reverse();
  const g = loft(sections, { closed: true, caps });
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// Aerofoil helpers
// ---------------------------------------------------------------------------

/**
 * Closed inverted-aerofoil ring in chord space, ordered so that a wing lofted
 * from left (-x) to right (+x) faces outward: counter-clockwise in (chord, thickness).
 */
function aerofoilProfile(n = 9, thickness = 0.09, camber = 0.085) {
  const yt = (x) => 5 * thickness * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const yc = (x) => -camber * 4 * x * (1 - x);   // negative camber = downforce
  const upper = [], lower = [];
  for (let i = 0; i <= n; i++) {
    // Cosine spacing packs points at the leading edge where curvature is high.
    const x = 0.5 * (1 - Math.cos((i / n) * Math.PI));
    upper.push(new THREE.Vector2(x, yc(x) + yt(x) * 0.5));
    lower.push(new THREE.Vector2(x, yc(x) - yt(x) * 0.5));
  }
  // LE -> upper -> TE -> lower -> LE.
  return [...upper, ...lower.slice(1, -1).reverse()];
}

/**
 * Lofts a wing from spanwise stations, ordered left (-x) to right (+x).
 * `aoa` positive raises the trailing edge (more downforce on an inverted wing).
 * `roll` rotates the section about +Z, which is how a modern rear wing tip
 * curls up into its endplate.
 */
function buildWingGeometry(stations, o = {}) {
  const { profileN = 9, thickness = 0.085, camber = 0.09 } = o;
  const profile = aerofoilProfile(profileN, thickness, camber);
  const sections = stations.map((st) => {
    const c = st.chord;
    const ca = Math.cos(st.aoa), sa = Math.sin(st.aoa);
    const roll = st.roll ?? 0;
    const cr = Math.cos(roll), sr = Math.sin(roll);
    return profile.map((p) => {
      const dz = p.x * c, dy = p.y * c;
      const uy = dz * sa + dy * ca;          // vertical offset after angle of attack
      const uz = dz * ca - dy * sa;          // chordwise offset
      return new THREE.Vector3(st.x - uy * sr, st.y + uy * cr, st.zLE + uz);
    });
  });
  const g = loft(sections, { closed: true, caps: true });
  g.computeVertexNormals();
  return g;
}

/**
 * An upright plate drawn in the (carZ, carY) plane and extruded across X.
 * `curl(y, z)` optionally bends it outward — the front-wing endplate flick.
 */
function plateGeometry(outline, thickness, o = {}) {
  const { curveSegments = 4, curl = null } = o;
  const shape = new THREE.Shape();
  outline.forEach((p, i) => (i ? shape.lineTo(p[0], p[1]) : shape.moveTo(p[0], p[1])));
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: thickness, bevelEnabled: true,
    bevelSize: thickness * 0.4, bevelThickness: thickness * 0.4, bevelSegments: 1, curveSegments,
  });
  g.translate(0, 0, -thickness / 2);
  // Shape-x -> +Z, extrusion depth -> X: the plate ends up upright and facing
  // sideways at the Z positions it was drawn at.
  g.rotateY(-Math.PI / 2);
  if (curl) {
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + curl(pos.getY(i), pos.getZ(i)));
    pos.needsUpdate = true;
    g.computeVertexNormals();
  }
  return g;
}

/**
 * A thin vertical blade swept along a horizontal path — floor fences, diffuser
 * strakes, barge boards, turning vanes. Path entries are {x, z, y0, y1}.
 */
function bladeGeometry(path, thickness) {
  const half = thickness * 0.5;
  const sections = path.map((p, i) => {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
    const tx = b.x - a.x, tz = b.z - a.z;
    const l = Math.hypot(tx, tz) || 1;
    // N = up x tangent, so the ring below reads clockwise along the path.
    const nx = tz / l, nz = -tx / l;
    return [
      new THREE.Vector3(p.x + nx * half, p.y1, p.z + nz * half),
      new THREE.Vector3(p.x - nx * half, p.y1, p.z - nz * half),
      new THREE.Vector3(p.x - nx * half, p.y0, p.z - nz * half),
      new THREE.Vector3(p.x + nx * half, p.y0, p.z + nz * half),
    ];
  });
  const g = loft(sections, { closed: true, caps: true });
  g.computeVertexNormals();
  return g;
}

/**
 * Stack rings drawn in the XZ plane along +Y — vertical struts with a real
 * aerofoil section (halo pillar, rear-wing swan necks, roll-hoop blade).
 * Rings are supplied as [{z, x}] and reordered to (cos a, -sin a) winding.
 */
function verticalLoft(rows) {
  const sections = rows.map((row) =>
    row.ring.map((p) => new THREE.Vector3(p.x, row.y, p.z))
  );
  const g = loft(sections, { closed: true, caps: true });
  g.computeVertexNormals();
  return g;
}

/** Symmetric aerofoil ring in the XZ plane, wound for a +Y loft. */
function strutRing(n, cz, chord, thick, sweep = 0) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const c = Math.cos(a), s = -Math.sin(a);
    // (c) walks the chord, (s) the thickness; |c|^0.7 fattens the nose.
    const zc = cz + (chord * 0.5) * (-c) + sweep;
    const xc = (thick * 0.5) * s * Math.pow(1 - c * c, 0.25) * 1.35;
    pts.push({ z: zc, x: xc });
  }
  return pts;
}

/**
 * Sweep a closed 2-D profile along a curve using Frenet frames.
 * Profile is in (normal, binormal) and must be counter-clockwise.
 */
function sweepProfile(curve, profile, segments) {
  const frames = curve.computeFrenetFrames(segments, false);
  const sections = [];
  for (let i = 0; i <= segments; i++) {
    const p = curve.getPointAt(i / segments);
    const N = frames.normals[i], B = frames.binormals[i];
    sections.push(profile.map((q) => new THREE.Vector3(
      p.x + N.x * q.x + B.x * q.y,
      p.y + N.y * q.x + B.y * q.y,
      p.z + N.z * q.x + B.z * q.y,
    )));
  }
  const g = loft(sections, { closed: true, caps: true });
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// Body station tables
// ---------------------------------------------------------------------------

/** Nose cone: tip at the wing, climbing to the front bulkhead. */
const NOSE = [
  { z: -3.020, hw: 0.072, yBot: 0.168, yTop: 0.272, nTop: 2.6, nBot: 2.4 },
  { z: -2.900, hw: 0.088, yBot: 0.162, yTop: 0.298, nTop: 2.8, nBot: 2.5 },
  { z: -2.680, hw: 0.104, yBot: 0.158, yTop: 0.330, nTop: 3.0, nBot: 2.6 },
  { z: -2.380, hw: 0.122, yBot: 0.160, yTop: 0.366, nTop: 3.1, nBot: 2.7 },
  { z: -2.060, hw: 0.146, yBot: 0.166, yTop: 0.406, nTop: 3.2, nBot: 2.8 },
  { z: -1.780, hw: 0.180, yBot: 0.172, yTop: 0.452, nTop: 3.3, nBot: 2.9 },
  { z: -1.540, hw: 0.220, yBot: 0.178, yTop: 0.500, nTop: 3.4, nBot: 3.0 },
  { z: -1.340, hw: 0.262, yBot: 0.184, yTop: 0.545, nTop: 3.5, nBot: 3.0 },
];

/** Survival cell: front bulkhead to the back of the cockpit. */
const TUB = [
  { z: -1.360, hw: 0.258, yBot: 0.184, yTop: 0.542, nTop: 3.5, nBot: 3.0 },
  { z: -1.120, hw: 0.300, yBot: 0.132, yTop: 0.572, nTop: 3.7, nBot: 3.2 },
  { z: -0.820, hw: 0.338, yBot: 0.098, yTop: 0.594, nTop: 4.0, nBot: 3.4 },
  { z: -0.500, hw: 0.362, yBot: 0.078, yTop: 0.606, nTop: 4.2, nBot: 3.6 },
  { z: -0.180, hw: 0.376, yBot: 0.068, yTop: 0.616, nTop: 4.4, nBot: 3.8 },
  { z: 0.120, hw: 0.378, yBot: 0.064, yTop: 0.624, nTop: 4.4, nBot: 3.8 },
  { z: 0.400, hw: 0.360, yBot: 0.064, yTop: 0.634, nTop: 4.2, nBot: 3.6 },
  { z: 0.620, hw: 0.328, yBot: 0.068, yTop: 0.636, nTop: 4.0, nBot: 3.4 },
];

/** Roll hoop blade -> airbox -> engine cover -> gearbox -> crash structure. */
const COVER = [
  { z: -0.090, hw: 0.072, yBot: 0.600, yTop: 0.975, nTop: 2.6, nBot: 3.0 },
  { z: 0.060, hw: 0.116, yBot: 0.545, yTop: 0.995, nTop: 3.0, nBot: 3.4 },
  { z: 0.220, hw: 0.156, yBot: 0.480, yTop: 0.988, nTop: 3.4, nBot: 3.6 },
  { z: 0.460, hw: 0.184, yBot: 0.415, yTop: 0.946, nTop: 3.6, nBot: 3.6 },
  { z: 0.760, hw: 0.192, yBot: 0.362, yTop: 0.874, nTop: 3.6, nBot: 3.4 },
  { z: 1.080, hw: 0.176, yBot: 0.330, yTop: 0.790, nTop: 3.4, nBot: 3.2 },
  { z: 1.400, hw: 0.146, yBot: 0.312, yTop: 0.706, nTop: 3.2, nBot: 3.0 },
  { z: 1.720, hw: 0.112, yBot: 0.302, yTop: 0.618, nTop: 3.0, nBot: 2.8 },
  { z: 2.020, hw: 0.082, yBot: 0.300, yTop: 0.534, nTop: 2.8, nBot: 2.6 },
  { z: 2.260, hw: 0.060, yBot: 0.306, yTop: 0.474, nTop: 2.6, nBot: 2.5 },
  { z: 2.440, hw: 0.042, yBot: 0.320, yTop: 0.428, nTop: 2.4, nBot: 2.4 },
];

/**
 * Sidepod: letterbox inlet, maximum volume over the front of the floor, then a
 * hard coke-bottle taper. `waist` is the undercut — the lower half tucks in
 * over the floor's venturi inlet.
 */
const POD = [
  { z: -0.895, x: 0.572, hw: 0.116, yBot: 0.252, yTop: 0.404, nTop: 4.6, nBot: 4.0, waist: 0.62 },
  { z: -0.720, x: 0.590, hw: 0.166, yBot: 0.222, yTop: 0.432, nTop: 5.0, nBot: 4.0, waist: 0.52 },
  { z: -0.400, x: 0.578, hw: 0.232, yBot: 0.188, yTop: 0.458, nTop: 5.4, nBot: 3.8, waist: 0.42 },
  { z: 0.000, x: 0.546, hw: 0.276, yBot: 0.170, yTop: 0.470, nTop: 5.6, nBot: 3.6, waist: 0.36 },
  { z: 0.400, x: 0.502, hw: 0.288, yBot: 0.160, yTop: 0.466, nTop: 5.4, nBot: 3.6, waist: 0.35 },
  { z: 0.800, x: 0.438, hw: 0.272, yBot: 0.156, yTop: 0.446, nTop: 5.0, nBot: 3.6, waist: 0.38 },
  { z: 1.150, x: 0.356, hw: 0.226, yBot: 0.156, yTop: 0.416, nTop: 4.4, nBot: 3.4, waist: 0.44 },
  { z: 1.450, x: 0.264, hw: 0.166, yBot: 0.162, yTop: 0.382, nTop: 3.8, nBot: 3.2, waist: 0.54 },
  { z: 1.700, x: 0.172, hw: 0.100, yBot: 0.176, yTop: 0.344, nTop: 3.2, nBot: 3.0, waist: 0.70 },
  { z: 1.820, x: 0.110, hw: 0.052, yBot: 0.200, yTop: 0.312, nTop: 2.8, nBot: 2.8, waist: 0.85 },
];

// ---------------------------------------------------------------------------
// Body parts
// ---------------------------------------------------------------------------

function buildNose(D) {
  return bodyUV(bodyLoft(NOSE, D.ring));
}

function buildTub(D) {
  return bodyUV(bodyLoft(TUB, D.ring));
}

function buildEngineCover(D) {
  return bodyUV(bodyLoft(COVER, D.ring));
}

function buildSidepod(side, D) {
  const stations = POD.map((s) => ({ ...s, x: side * s.x }));
  return bodyUV(bodyLoft(stations, D.ring));
}

/**
 * The dark throat behind an inlet. Sections run from the deep end to the mouth
 * so the loft's normals point INWARD and we see the inside of the duct.
 */
function buildInletThroat(sections, ring) {
  const rings = sections.map((s) => bodySection(ring, s)).reverse();
  const g = loft(rings, { closed: true, caps: false });
  g.computeVertexNormals();
  return g;
}

function buildSidepodInlet(side, D) {
  return buildInletThroat([
    { z: -0.884, x: side * 0.572, hw: 0.098, yBot: 0.266, yTop: 0.390, nTop: 4.6, nBot: 4.0 },
    { z: -0.760, x: side * 0.560, hw: 0.084, yBot: 0.276, yTop: 0.376, nTop: 4.0, nBot: 3.6 },
    { z: -0.560, x: side * 0.520, hw: 0.056, yBot: 0.292, yTop: 0.352, nTop: 3.2, nBot: 3.0 },
  ], Math.max(10, D.ring >> 1));
}

function buildAirboxInlet(D) {
  return buildInletThroat([
    { z: -0.082, hw: 0.058, yBot: 0.828, yTop: 0.958, nTop: 2.4, nBot: 2.6 },
    { z: 0.040, hw: 0.048, yBot: 0.842, yTop: 0.944, nTop: 2.4, nBot: 2.6 },
    { z: 0.200, hw: 0.030, yBot: 0.868, yTop: 0.918, nTop: 2.2, nBot: 2.4 },
  ], Math.max(10, D.ring >> 1));
}

/** Secondary cooling inlets either side of the roll hoop. */
function buildHoopInlets(D) {
  const parts = [];
  for (const side of [-1, 1]) {
    parts.push(buildInletThroat([
      { z: -0.040, x: side * 0.104, hw: 0.034, yBot: 0.700, yTop: 0.820, nTop: 3.0, nBot: 3.0 },
      { z: 0.120, x: side * 0.108, hw: 0.024, yBot: 0.716, yTop: 0.796, nTop: 2.6, nBot: 2.6 },
    ], Math.max(8, D.ring >> 2)));
  }
  return mergeGeometries(parts);
}

/**
 * Floor: flat plank section, venturi tunnel exits, and a diffuser that kicks up
 * hard behind the rear axle line. Rows are (z, halfWidth, upper surface y).
 */
const FLOOR_ROWS = [
  { z: -1.640, hw: 0.270, y: 0.066 },
  { z: -1.400, hw: 0.480, y: 0.062 },
  { z: -1.120, hw: 0.660, y: 0.058 },
  { z: -0.820, hw: 0.760, y: 0.055 },
  { z: -0.400, hw: 0.806, y: 0.052 },
  { z: 0.200, hw: 0.824, y: 0.050 },
  { z: 0.800, hw: 0.820, y: 0.050 },
  { z: 1.200, hw: 0.782, y: 0.054 },
  { z: 1.440, hw: 0.700, y: 0.064 },
  { z: 1.620, hw: 0.598, y: 0.088 },
  { z: 1.860, hw: 0.540, y: 0.152 },
  { z: 2.120, hw: 0.512, y: 0.244 },
  { z: 2.320, hw: 0.502, y: 0.318 },
  { z: 2.430, hw: 0.498, y: 0.352 },
];

function buildFloor(D) {
  const cols = D.extras ? 14 : 8;
  const sections = FLOOR_ROWS.map((r) => {
    const pts = [];
    // Bottom edge, right -> left; then top edge, left -> right. Clockwise
    // looking along +Z, which is what the loft needs.
    for (let i = 0; i < cols; i++) {
      const t = i / (cols - 1);
      pts.push(new THREE.Vector3(r.hw - 2 * r.hw * t, r.y - 0.024, r.z));
    }
    for (let i = 0; i < cols; i++) {
      const t = i / (cols - 1);
      pts.push(new THREE.Vector3(-r.hw + 2 * r.hw * t, r.y, r.z));
    }
    return pts;
  });
  const g = loft(sections, { closed: true, caps: true });
  // Flat part: project UVs from XZ so the weave does not smear.
  const uv = g.getAttribute('uv');
  const pos = g.getAttribute('position');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) * 1.2, pos.getZ(i) * 1.2);
  uv.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}

/** Diffuser side walls, strakes, gurney and the tunnel-exit ceiling kick. */
function buildDiffuser(D) {
  const parts = [];
  for (const side of [-1, 1]) {
    // Outer wall, following the floor edge down to the plane.
    const wall = plateGeometry([
      [1.560, 0.048], [2.440, 0.048], [2.440, 0.340], [2.120, 0.244], [1.860, 0.140], [1.620, 0.078],
    ], 0.018);
    wall.translate(side * 0.502, 0, 0);
    parts.push(wall);

    for (let i = 0; i < D.strakes; i++) {
      const x = side * (0.150 + i * 0.135);
      const s = plateGeometry([
        [1.700 + i * 0.06, 0.050], [2.430, 0.050], [2.430, 0.322 - i * 0.02], [1.700 + i * 0.06, 0.088 + i * 0.012],
      ], 0.012);
      s.translate(x, 0, 0);
      parts.push(s);
    }
  }
  // Trailing gurney across the diffuser exit.
  const gurney = new THREE.BoxGeometry(1.00, 0.030, 0.012);
  gurney.translate(0, 0.366, 2.432);
  parts.push(gurney);
  return mergeGeometries(parts);
}

/** Curved floor fences at the venturi inlet — very visible on a modern car. */
function buildFloorFences(D) {
  const parts = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < D.fences; i++) {
      const f = i / Math.max(1, D.fences - 1);
      const path = [];
      const steps = D.extras ? 7 : 4;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const z = -1.660 + t * (0.760 + f * 0.180);
        const x = side * (0.180 + f * 0.150 + Math.pow(t, 1.5) * (0.360 + f * 0.180));
        const h = 0.055 + f * 0.020 + Math.sin(t * Math.PI) * 0.048;
        path.push({ x, z, y0: 0.052 - t * 0.008, y1: 0.052 + h });
      }
      parts.push(bladeGeometry(path, 0.011));
    }
    // Floor edge lip + the little edge wing fins that sit on it.
    const edge = [];
    for (let k = 0; k <= 8; k++) {
      const t = k / 8;
      const z = -0.700 + t * 2.100;
      const hw = 0.760 + Math.sin(t * Math.PI) * 0.070 - Math.pow(Math.max(0, t - 0.72) / 0.28, 2) * 0.220;
      edge.push({ x: side * hw, z, y0: 0.046, y1: 0.078 + Math.sin(t * Math.PI) * 0.014 });
    }
    parts.push(bladeGeometry(edge, 0.016));
  }
  return mergeGeometries(parts);
}

/** Sidepod-front deflectors and the under-chassis turning vanes. */
function buildBargeboards(D) {
  const parts = [];
  const steps = D.extras ? 6 : 3;
  for (const side of [-1, 1]) {
    // Tall inlet-front deflector wrapping around the sidepod shoulder.
    const outer = [];
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const z = -1.180 + t * 0.560;
      const x = side * (0.430 + Math.pow(t, 1.4) * 0.300);
      outer.push({ x, z, y0: 0.130 + t * 0.060, y1: 0.330 + t * 0.090 });
    }
    parts.push(bladeGeometry(outer, 0.014));

    // Inner vane under the chassis, feeding the floor.
    const inner = [];
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const z = -1.320 + t * 0.500;
      const x = side * (0.300 + Math.pow(t, 1.6) * 0.200);
      inner.push({ x, z, y0: 0.090 + t * 0.030, y1: 0.230 + t * 0.070 });
    }
    parts.push(bladeGeometry(inner, 0.011));

    if (D.extras) {
      // Mirror-stalk winglet / sidepod shoulder vane.
      const wing = [];
      for (let k = 0; k <= 4; k++) {
        const t = k / 4;
        const z = -0.860 + t * 0.320;
        const x = side * (0.520 + t * 0.180);
        wing.push({ x, z, y0: 0.408 + t * 0.010, y1: 0.436 + t * 0.014 });
      }
      parts.push(bladeGeometry(wing, 0.010));
    }
  }
  return mergeGeometries(parts);
}

function buildFrontWing(D) {
  const parts = [];
  const hs = FW_HALF_SPAN;
  const elements = [
    { zLE: -3.075, chord: 0.470, y: 0.056, aoa: 0.05, tipRise: 0.030, from: 0.00, sweep: 0.050 },
    { zLE: -2.985, chord: 0.290, y: 0.128, aoa: 0.24, tipRise: 0.046, from: 0.115, sweep: 0.062 },
    { zLE: -2.905, chord: 0.228, y: 0.198, aoa: 0.44, tipRise: 0.056, from: 0.135, sweep: 0.070 },
    { zLE: -2.835, chord: 0.172, y: 0.262, aoa: 0.62, tipRise: 0.064, from: 0.155, sweep: 0.076 },
  ];
  for (const e of elements) {
    const stations = [];
    for (let i = 0; i <= D.wingSteps; i++) {
      const t = i / D.wingSteps;
      const x = -hs + 2 * hs * t;
      const a = Math.abs(x) / hs;
      if (Math.abs(x) < e.from) {
        // Regulation neutral central section: flat, minimum incidence.
        stations.push({ x, zLE: e.zLE, y: e.y, chord: e.chord * 0.94, aoa: e.aoa * 0.30 });
      } else {
        const b = (Math.abs(x) - e.from) / (hs - e.from);
        stations.push({
          x,
          zLE: e.zLE + Math.pow(b, 2.0) * e.sweep,
          y: e.y + Math.pow(b, 2.3) * e.tipRise,
          chord: e.chord * (1 - Math.pow(b, 2.6) * 0.30),
          aoa: e.aoa * (1 + b * 0.30),
          roll: Math.pow(smooth(0.80, 1.0, a), 1.4) * 0.55,
        });
      }
    }
    parts.push(buildWingGeometry(stations, { profileN: D.wingN, thickness: 0.070, camber: 0.105 }));
  }

  // Endplate: tall, sculpted, with the outboard flick at the top that throws
  // the wake around the front tyre.
  const outline = [
    [-3.150, 0.014], [-2.960, 0.006], [-2.790, 0.014], [-2.680, 0.070],
    [-2.628, 0.190], [-2.640, 0.318], [-2.712, 0.408], [-2.870, 0.442],
    [-3.030, 0.408], [-3.128, 0.286],
  ];
  for (const side of [-1, 1]) {
    const g = plateGeometry(outline, 0.020, {
      curveSegments: D.extras ? 5 : 2,
      curl: (y) => side * (smooth(0.20, 0.44, y) * 0.075 + smooth(0.0, 0.06, 0.06 - y) * 0.030),
    });
    g.translate(side * hs, 0, 0);
    parts.push(g);

    if (D.extras) {
      // Outboard diveplane on the endplate.
      const dive = [];
      for (let k = 0; k <= 4; k++) {
        const t = k / 4;
        dive.push({
          x: side * (hs + 0.020 + t * 0.062), zLE: -2.980 + t * 0.030,
          y: 0.300 + t * 0.030, chord: 0.150 - t * 0.030, aoa: 0.30 + t * 0.10,
        });
      }
      if (side < 0) dive.reverse();
      parts.push(buildWingGeometry(dive, { profileN: 5, thickness: 0.09, camber: 0.10 }));
    }
  }

  // Nose-to-mainplane pylons.
  for (const side of [-1, 1]) {
    const p = plateGeometry([[-2.990, 0.078], [-2.760, 0.104], [-2.760, 0.196], [-2.990, 0.166]], 0.032);
    p.translate(side * 0.086, 0, 0);
    parts.push(p);
  }
  return mergeGeometries(parts);
}

function buildRearWing(D) {
  const parts = [];
  const hs = RW_HALF_SPAN;

  // Main plane — spoon-shaped, tips rolling up into the endplates.
  const main = [];
  for (let i = 0; i <= D.wingSteps; i++) {
    const t = i / D.wingSteps;
    const x = -hs + 2 * hs * t;
    const a = Math.abs(x) / hs;
    const roll = Math.pow(smooth(0.72, 1.0, a), 1.3) * 1.20;
    main.push({
      x: Math.sign(x) * hs * (a - smooth(0.80, 1.0, a) * 0.085),
      zLE: 2.100 - smooth(0.55, 1.0, a) * 0.020,
      y: 0.700 + smooth(0.62, 1.0, a) * 0.062,
      chord: 0.300 - smooth(0.75, 1.0, a) * 0.040,
      aoa: 0.28,
      roll: Math.sign(x) * roll,
    });
  }
  parts.push(buildWingGeometry(main, { profileN: D.wingN, thickness: 0.090, camber: 0.115 }));

  // Beam wing: two elements bridging the diffuser exit to the endplates.
  for (const [y, chord, aoa] of [[0.372, 0.196, 0.34], [0.298, 0.150, 0.26]]) {
    const beam = [];
    for (let i = 0; i <= Math.max(5, D.wingSteps - 4); i++) {
      const n = Math.max(5, D.wingSteps - 4);
      const t = i / n;
      const x = -0.470 + 0.940 * t;
      beam.push({ x, zLE: 2.150, y: y + Math.pow(Math.abs(x) / 0.47, 3) * 0.016, chord, aoa });
    }
    parts.push(buildWingGeometry(beam, { profileN: Math.max(4, D.wingN - 2), thickness: 0.080, camber: 0.100 }));
  }

  // Endplates with the trailing louvre slots.
  const outline = [
    [2.010, 0.330], [2.510, 0.352], [2.545, 0.560], [2.530, 0.860],
    [2.470, 0.985], [2.230, 1.000], [2.030, 0.940], [1.990, 0.620],
  ];
  for (const side of [-1, 1]) {
    const g = plateGeometry(outline, 0.014, {
      curveSegments: D.extras ? 4 : 2,
      curl: (y, z) => side * smooth(2.30, 2.55, z) * smooth(0.70, 0.98, y) * 0.030,
    });
    g.translate(side * hs, 0, 0);
    parts.push(g);

    if (D.extras) {
      for (let i = 0; i < 4; i++) {
        const l = new THREE.BoxGeometry(0.030, 0.014, 0.115);
        l.rotateX(0.42);
        l.translate(side * (hs + 0.017), 0.700 + i * 0.062, 2.400 - i * 0.020);
        parts.push(l);
      }
    }
  }

  // Swan-neck pylons: they hang the main plane from above, off the crash structure.
  for (const side of [-1, 1]) {
    const p = plateGeometry([
      [2.250, 0.470], [2.330, 0.470], [2.250, 0.700], [2.150, 0.790], [2.120, 0.782], [2.190, 0.660],
    ], 0.026, { curveSegments: 2 });
    p.translate(side * 0.098, 0, 0);
    parts.push(p);
  }
  return mergeGeometries(parts);
}

/** DRS flap, authored about its own hinge (pivot at the flap leading edge). */
function buildDrsFlap(D) {
  const hs = 0.448;
  const stations = [];
  for (let i = 0; i <= Math.max(6, D.wingSteps - 2); i++) {
    const n = Math.max(6, D.wingSteps - 2);
    const t = i / n;
    const x = -hs + 2 * hs * t;
    const a = Math.abs(x) / hs;
    stations.push({ x, zLE: 0, y: -Math.pow(a, 3) * 0.010, chord: 0.200 - Math.pow(a, 3) * 0.018, aoa: 0 });
  }
  const g = buildWingGeometry(stations, { profileN: D.wingN, thickness: 0.070, camber: 0.095 });
  // End fins so the flap does not read as a floating slab when it opens.
  const parts = [g];
  for (const side of [-1, 1]) {
    const f = new THREE.BoxGeometry(0.010, 0.052, 0.190);
    f.translate(side * (hs + 0.006), 0.004, 0.096);
    parts.push(f);
  }
  return mergeGeometries(parts);
}

function buildHalo(D) {
  const parts = [];
  const ring = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.352, 0.512, 0.216),
    new THREE.Vector3(-0.378, 0.632, -0.130),
    new THREE.Vector3(-0.318, 0.730, -0.470),
    new THREE.Vector3(-0.158, 0.778, -0.690),
    new THREE.Vector3(0.000, 0.786, -0.748),
    new THREE.Vector3(0.158, 0.778, -0.690),
    new THREE.Vector3(0.318, 0.730, -0.470),
    new THREE.Vector3(0.378, 0.632, -0.130),
    new THREE.Vector3(0.352, 0.512, 0.216),
  ], false, 'catmullrom', 0.5);

  // Teardrop section: 34 mm across, 58 mm deep, tapered to a trailing edge.
  const profile = [];
  const pn = D.extras ? 14 : 8;
  for (let i = 0; i < pn; i++) {
    const a = (i / pn) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const taper = 1 - 0.42 * Math.max(0, sa);            // thin the upper edge
    profile.push(new THREE.Vector2(ca * 0.017 * taper, sa * (sa > 0 ? 0.034 : 0.026)));
  }
  parts.push(sweepProfile(ring, profile, D.arc));

  // Central pylon: a real aerofoil blade, not a tube.
  const rows = [];
  const steps = D.extras ? 6 : 3;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const y = 0.406 + t * 0.372;
    const chord = 0.132 - t * 0.028;
    const thick = 0.046 - t * 0.014;
    rows.push({ y, ring: strutRing(D.extras ? 12 : 8, -0.766 - t * 0.006, chord, thick) });
  }
  parts.push(verticalLoft(rows));

  // Rear halo mounts into the tub shoulders.
  for (const side of [-1, 1]) {
    const m = new THREE.BoxGeometry(0.048, 0.070, 0.060);
    m.translate(side * 0.352, 0.498, 0.212);
    parts.push(m);
  }
  return mergeGeometries(parts);
}

/** Cockpit opening: coaming rim, interior trough, headrest surround. */
function buildCockpit(D) {
  const parts = [];
  const seg = D.extras ? 26 : 14;

  // Coaming: a raised rim following the opening, slightly proud of the tub.
  const rimPath = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const z = -0.640 + t * 0.840;
    const hw = 0.300 * Math.sqrt(Math.max(0.02, 1 - Math.pow((t - 0.46) / 0.60, 2)));
    const st = stationAt(TUB, z);
    rimPath.push({ z, hw, y: st.yTop });
  }
  const rimSections = [];
  for (const p of rimPath) {
    // A closed ring that hugs the opening: outer lip, top, inner lip, underside.
    const pts = [];
    const n = 8;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push(new THREE.Vector3(
        Math.cos(a) * (p.hw + 0.026),
        p.y - 0.012 + Math.sin(a) * 0.016,
        p.z,
      ));
    }
    rimSections.push(pts);
  }
  {
    const g = loft(rimSections, { closed: true, caps: true });
    g.computeVertexNormals();
    parts.push(g);
  }

  // Interior trough — a bucket the driver sits in, visible through the opening.
  const trough = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const z = -0.640 + t * 0.840;
    const hw = 0.286 * Math.sqrt(Math.max(0.02, 1 - Math.pow((t - 0.46) / 0.60, 2)));
    const st = stationAt(TUB, z);
    trough.push(bodySection(D.extras ? 18 : 10, {
      z, hw, yTop: st.yTop - 0.006, yBot: st.yTop - 0.300, nTop: 6, nBot: 3,
    }));
  }
  {
    const g = loft(trough, { closed: true, caps: true });
    g.computeVertexNormals();
    parts.push(g);
  }

  // Headrest: the padded horseshoe behind the driver's helmet.
  const hr = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    const z = 0.030 + t * 0.230;
    hr.push(bodySection(D.extras ? 16 : 10, {
      z, hw: 0.250 - t * 0.040, yTop: 0.690 - t * 0.050, yBot: 0.500, nTop: 3.2, nBot: 4,
    }));
  }
  {
    const g = loft(hr, { closed: true, caps: true });
    g.computeVertexNormals();
    parts.push(g);
  }

  // Dash bulkhead ahead of the driver.
  const dash = new THREE.BoxGeometry(0.300, 0.090, 0.120);
  dash.translate(0, 0.520, -0.560);
  parts.push(dash);
  return mergeGeometries(parts);
}

function buildDriverBody(D) {
  const parts = [];
  const seg = D.extras ? 12 : 6;

  const shoulders = new THREE.CapsuleGeometry(0.116, 0.230, Math.max(3, seg >> 1), seg);
  shoulders.rotateZ(Math.PI / 2);
  shoulders.scale(1.0, 1.0, 0.86);
  shoulders.translate(0, 0.498, 0.052);
  parts.push(shoulders);

  // HANS collar.
  const collar = new THREE.TorusGeometry(0.106, 0.026, Math.max(4, seg >> 1), seg);
  collar.rotateX(Math.PI / 2 - 0.22);
  collar.translate(0, 0.582, -0.010);
  parts.push(collar);

  if (D.extras) {
    for (const side of [-1, 1]) {
      const upper = new THREE.CapsuleGeometry(0.052, 0.200, 3, 8);
      upper.rotateX(1.20);
      upper.translate(side * 0.150, 0.516, -0.180);
      parts.push(upper);
      const fore = new THREE.CapsuleGeometry(0.044, 0.190, 3, 8);
      fore.rotateX(1.42);
      fore.translate(side * 0.126, 0.508, -0.372);
      parts.push(fore);
      const glove = new THREE.SphereGeometry(0.052, 8, 6);
      glove.translate(side * 0.116, 0.520, -0.470);
      parts.push(glove);
    }
  }
  return mergeGeometries(parts);
}

function buildHelmetShell(D) {
  const seg = D.extras ? 20 : 10;
  const helmet = new THREE.SphereGeometry(0.140, seg, Math.max(6, seg - 4));
  helmet.scale(1.0, 1.04, 1.10);
  helmet.translate(0, 0.662, -0.184);
  if (!D.extras) return helmet;
  const parts = [helmet];
  // Aero fin along the crown and the chin bar.
  const fin = new THREE.BoxGeometry(0.016, 0.030, 0.150);
  fin.translate(0, 0.796, -0.150);
  parts.push(fin);
  const chin = new THREE.BoxGeometry(0.170, 0.052, 0.048);
  chin.translate(0, 0.594, -0.318);
  parts.push(chin);
  return mergeGeometries(parts);
}

function buildHelmetStripe(D) {
  const seg = D.extras ? 20 : 10;
  const band = new THREE.SphereGeometry(0.1425, seg, Math.max(6, seg - 4), 0, Math.PI * 2, 0.70, 0.34);
  band.scale(1.0, 1.04, 1.10);
  band.translate(0, 0.662, -0.184);
  return band;
}

function buildVisor(D) {
  const seg = D.extras ? 22 : 12;
  const g = new THREE.SphereGeometry(0.1435, seg, Math.max(8, seg - 6), Math.PI * 0.62, Math.PI * 0.76, Math.PI * 0.40, Math.PI * 0.30);
  g.scale(1.0, 1.04, 1.10);
  g.translate(0, 0.662, -0.184);
  return g;
}

function buildSteeringWheel(D) {
  const parts = [];
  const shape = new THREE.Shape();
  const w = 0.140, h = 0.098, r = 0.026;
  shape.moveTo(-w + r, -h);
  shape.lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r);
  shape.lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h);
  shape.lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r);
  shape.lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  const hole = new THREE.Path();
  hole.moveTo(-0.062, -0.030);
  hole.lineTo(0.062, -0.030);
  hole.lineTo(0.062, 0.052);
  hole.lineTo(-0.062, 0.052);
  shape.holes.push(hole);
  const face = new THREE.ExtrudeGeometry(shape, {
    depth: 0.030, bevelEnabled: true, bevelSize: 0.006, bevelThickness: 0.005,
    bevelSegments: 1, curveSegments: D.extras ? 3 : 1,
  });
  parts.push(face);
  for (const side of [-1, 1]) {
    const grip = new THREE.CapsuleGeometry(0.020, 0.070, 2, D.extras ? 8 : 5);
    grip.rotateZ(0.30 * side);
    grip.translate(side * 0.128, -0.020, 0.026);
    parts.push(grip);
  }
  const g = mergeGeometries(parts);
  g.rotateX(-0.40);
  g.translate(0, 0.540, -0.492);
  return g;
}

function buildMirrors(D) {
  const parts = [];
  for (const side of [-1, 1]) {
    // Aerofoil stalk.
    const stalk = [];
    for (let k = 0; k <= 4; k++) {
      const t = k / 4;
      stalk.push({
        x: side * (0.320 + t * 0.230), zLE: -0.470 - t * 0.010,
        y: 0.560 + t * 0.006, chord: 0.115, aoa: 0.06,
      });
    }
    if (side < 0) stalk.reverse();
    parts.push(buildWingGeometry(stalk, { profileN: 4, thickness: 0.12, camber: 0.02 }));

    const pod = bodyLoft([
      { z: -0.520, x: side * 0.560, hw: 0.026, yTop: 0.596, yBot: 0.542, nTop: 3, nBot: 3 },
      { z: -0.478, x: side * 0.566, hw: 0.036, yTop: 0.606, yBot: 0.534, nTop: 4, nBot: 4 },
      { z: -0.432, x: side * 0.566, hw: 0.036, yTop: 0.606, yBot: 0.534, nTop: 5, nBot: 5 },
      { z: -0.418, x: side * 0.564, hw: 0.032, yTop: 0.602, yBot: 0.538, nTop: 5, nBot: 5 },
    ], D.extras ? 14 : 8);
    parts.push(pod);
  }
  return mergeGeometries(parts);
}

function buildMirrorGlass() {
  const parts = [];
  for (const side of [-1, 1]) {
    const g = new THREE.PlaneGeometry(0.066, 0.062);
    g.rotateY(Math.PI);
    g.translate(side * 0.566, 0.570, -0.412);
    parts.push(g);
  }
  return mergeGeometries(parts);
}

/** Engine-cover cooling louvres, following the cover surface. */
function buildLouvres(D) {
  const parts = [];
  const n = 7;
  for (const side of [-1, 1]) {
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const z = 1.020 + t * 0.560;
      const st = stationAt(COVER, z);
      const g = new THREE.BoxGeometry(0.008, 0.026, 0.086);
      g.rotateX(-0.22);
      g.rotateZ(side * 0.24);
      g.translate(side * (st.hw * 0.80), st.yTop - 0.070 - t * 0.030, z);
      parts.push(g);
    }
    // Sidepod exit gills.
    for (let i = 0; i < 4; i++) {
      const t = i / 3;
      const z = 1.180 + t * 0.290;
      const st = stationAt(POD, z);
      const g = new THREE.BoxGeometry(0.007, 0.022, 0.070);
      g.rotateZ(side * 0.30);
      g.translate(side * (st.x + st.hw * 0.72), st.yTop - 0.050, z);
      parts.push(g);
    }
  }
  return mergeGeometries(parts);
}

/** Panel shutlines: the joints a real car actually has. */
function buildShutlines(D) {
  const parts = [];
  parts.push(shutline(NOSE, -1.352, D.ring));
  parts.push(shutline(NOSE, -2.280, D.ring, { grow: 0.003 }));
  parts.push(shutline(COVER, 0.760, D.ring, { grow: 0.003 }));
  parts.push(shutline(COVER, 1.700, D.ring, { grow: 0.003 }));
  for (const side of [-1, 1]) {
    const pod = POD.map((s) => ({ ...s, x: side * s.x }));
    parts.push(shutline(pod, 0.300, D.ring, { grow: 0.003 }));
    parts.push(shutline(pod, 1.120, D.ring, { grow: 0.003 }));
  }
  return mergeGeometries(parts);
}

/** Non-moving aero fairings; the moving links live in wheels.js. */
function buildSuspensionFairings(D) {
  const parts = [];
  for (const side of [-1, 1]) {
    // Front upper-wishbone root fairings on the nose flank.
    const root = plateGeometry([[-1.700, 0.230], [-1.480, 0.250], [-1.480, 0.330], [-1.700, 0.318]], 0.040);
    root.translate(side * 0.236, 0, 0);
    parts.push(root);
    // Rear crash-structure side fairings / rear suspension roots.
    const rear = plateGeometry([[1.860, 0.300], [2.140, 0.320], [2.140, 0.420], [1.860, 0.430]], 0.034);
    rear.translate(side * 0.110, 0, 0);
    parts.push(rear);
  }
  if (D.extras) {
    // Nose camera pods.
    for (const side of [-1, 1]) {
      const cam = new THREE.BoxGeometry(0.050, 0.045, 0.090);
      cam.translate(side * 0.130, 0.300, -2.180);
      parts.push(cam);
      const stalk = new THREE.BoxGeometry(0.018, 0.070, 0.030);
      stalk.translate(side * 0.130, 0.255, -2.180);
      parts.push(stalk);
    }
  }
  return mergeGeometries(parts);
}

// ---------------------------------------------------------------------------

/**
 * All static body geometry, merged into one BufferGeometry per material name.
 * Cached per detail level: called once per level for the whole game.
 * @param {'high'|'low'} detail
 */
export function buildChassisGeometry(detail = 'high') {
  const level = DETAIL[detail] ? detail : 'low';
  return assets.geometry(`car/chassis/${level}`, () => {
    const D = detailOf(level);
    const buckets = new Map();
    const add = (mat, geo) => {
      if (!buckets.has(mat)) buckets.set(mat, []);
      buckets.get(mat).push(geo);
    };

    // Painted bodywork (livery-mapped).
    add('paint', buildNose(D));
    add('paint', buildTub(D));
    add('paint', buildEngineCover(D));
    add('paint', buildSidepod(-1, D));
    add('paint', buildSidepod(1, D));

    // Exposed carbon aero.
    add('carbon', buildFrontWing(D));
    add('carbon', buildRearWing(D));
    add('carbon', buildMirrors(D));

    // Matte carbon underbody and furniture.
    add('carbonMatte', buildFloor(D));
    add('carbonMatte', buildDiffuser(D));
    add('carbonMatte', buildFloorFences(D));
    add('carbonMatte', buildBargeboards(D));
    add('carbonMatte', buildHalo(D));
    add('carbonMatte', buildSuspensionFairings(D));
    add('carbonMatte', buildSidepodInlet(-1, D));
    add('carbonMatte', buildSidepodInlet(1, D));
    add('carbonMatte', buildAirboxInlet(D));
    if (D.extras) {
      add('carbonMatte', buildHoopInlets(D));
      add('carbonMatte', buildLouvres(D));
      add('carbonMatte', buildShutlines(D));
    }

    // Cockpit and driver.
    add('cockpitTrim', buildCockpit(D));
    add('cockpitTrim', buildDriverBody(D));
    add('paintSecondary', buildHelmetShell(D));
    add('accent', buildHelmetStripe(D));
    add('darkMetal', buildSteeringWheel(D));
    if (D.extras) {
      add('glass', buildVisor(D));
      add('glass', buildMirrorGlass());
    }

    // Exhaust: central tailpipe plus the two wastegates.
    const pipe = new THREE.CylinderGeometry(0.052, 0.058, 0.200, D.extras ? 16 : 8, 1, true);
    pipe.rotateX(Math.PI / 2);
    pipe.translate(0, 0.436, 2.400);
    add('exhaust', pipe);
    for (const side of [-1, 1]) {
      const wg = new THREE.CylinderGeometry(0.022, 0.024, 0.130, D.extras ? 10 : 6, 1, true);
      wg.rotateX(Math.PI / 2);
      wg.translate(side * 0.086, 0.470, 2.360);
      add('exhaust', wg);
    }

    // FIA rain light and the two lower floor lights.
    const light = new THREE.BoxGeometry(0.090, 0.130, 0.028);
    light.translate(0, 0.312, 2.430);
    add('rainLight', light);
    for (const side of [-1, 1]) {
      const l = new THREE.BoxGeometry(0.052, 0.052, 0.020);
      l.translate(side * 0.330, 0.318, 2.428);
      add('rainLight', l);
    }

    const merged = new Map();
    for (const [mat, list] of buckets) merged.set(mat, mergeGeometries(list));
    for (const g of merged.values()) g.computeBoundingSphere();
    return { buckets: merged, drsFlap: buildDrsFlap(D) };
  });
}

/** DRS flap hinge position, in car-local space. */
const DRS_HINGE = new THREE.Vector3(0, 0.848, 2.130);

export class CarModel {
  /**
   * @param {{team:object, driver:object}} entry from livery.fullGrid()
   * @param {{liveryTexture?:THREE.Texture, detail?:'high'|'low'}} opts
   */
  constructor(entry, opts = {}) {
    this.entry = entry;
    this.detail = DETAIL[opts.detail] ? opts.detail : 'low';
    this.group = new THREE.Group();
    this.group.name = `Car:${entry.team.id}:${entry.driver.code}`;

    const liveryTex = opts.liveryTexture ?? null;
    this.materials = createCarMaterials(entry.team, liveryTex);

    const { buckets, drsFlap } = buildChassisGeometry(this.detail);
    this.bodyMeshes = [];
    for (const [matName, geo] of buckets) {
      const mat = this.materials[matName] ?? this.materials.carbon;
      const m = new THREE.Mesh(geo, mat);
      m.castShadow = true;
      m.receiveShadow = matName !== 'glass';
      m.name = `body:${matName}`;
      this.group.add(m);
      this.bodyMeshes.push(m);
    }

    // Per-car decals that cannot live in the shared merged buckets: the
    // rear-wing number panel and the halo tip. Owned by car/materials.js.
    if (this.materials.decorate) this.group.add(this.materials.decorate(entry));

    // DRS flap on its own pivot. Closed = trailing edge up (an inverted wing);
    // open = the flap rotates down to near-horizontal and the slot stalls.
    this.drsPivot = new THREE.Group();
    this.drsPivot.position.copy(DRS_HINGE);
    const flap = new THREE.Mesh(drsFlap, this.materials.carbon);
    flap.castShadow = true;
    flap.receiveShadow = true;
    this.drsPivot.add(flap);
    this.group.add(this.drsPivot);
    this.drsClosedAngle = -0.62;
    this.drsOpenAngle = -0.04;
    this.setDRS(0);

    // Wheels + suspension.
    this.wheels = buildWheelSet(this.materials, {
      frontZ: AXLE_FRONT_Z, rearZ: AXLE_REAR_Z,
      frontTrack: TRACK_FRONT, rearTrack: TRACK_REAR,
      chassis: this.group,
      detail: opts.detail ?? 'high',
    });

    /** Named attachment points used by cameras, FX and audio. */
    this.anchors = {
      cockpitEye: new THREE.Vector3(0, 0.685, -0.245),
      chaseTarget: new THREE.Vector3(0, 0.58, 0.20),
      nose: new THREE.Vector3(0, 0.22, -2.95),
      tail: new THREE.Vector3(0, 0.45, 2.45),
      exhaust: new THREE.Vector3(0, 0.44, 2.52),
      roll: new THREE.Vector3(0, 0.99, 0.20),
      frontWing: new THREE.Vector3(0, 0.10, -2.95),
    };
  }

  /** @param {number} t 0 = closed, 1 = fully open. */
  setDRS(t) {
    this.drsOpen = t;
    this.drsPivot.rotation.x = THREE.MathUtils.lerp(this.drsClosedAngle, this.drsOpenAngle, t);
  }

  setSteer(rad) { this.wheels.setSteer(rad); }
  setWheelSpin(radArray) { this.wheels.setSpin(radArray); }
  setSuspension(travel) { this.wheels.setSuspension(travel); }
  setBrakeHeat(t) { this.materials.setBrakeHeat(t); }

  update(dt, state) { this.wheels.update(dt, state); }

  dispose() {
    this.materials.dispose();
    this.wheels.dispose();
  }
}

/** Convenience factory used by the engine and the AI. */
export function createCarModel(entry, opts = {}) {
  return new CarModel(entry, opts);
}
