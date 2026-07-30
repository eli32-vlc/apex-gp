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
import {
  bodyU, haloCurve, haloProfile, sweepUpLocked,
  createHelmetMaterial, HELMET_UV_SPARE,
} from './livery.js';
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

/**
 * Loft a station list into a closed body shell.
 * `tile` re-unwraps the result in metres — pass it for parts that go into a
 * carbon bucket instead of the livery-mapped `paint` bucket.
 */
function bodyLoft(stations, ring, { caps = true, reverse = false, tile = null } = {}) {
  const sections = stations.map((s) => bodySection(ring, s));
  if (reverse) sections.reverse();
  const g = loft(sections, { closed: true, caps });
  g.computeVertexNormals();
  if (tile) loftUV(g, sections, tile[0], tile[1]);
  return g;
}

// ---------------------------------------------------------------------------
// Carbon-weave UV scaling
// ---------------------------------------------------------------------------
//
// `materials.js` tiles the shared 0.25 m weave tile by (4, 8) for the `carbon`
// bucket and (3.4, 3.4) for `carbonMatte`, so ONE UV UNIT must span
// repeat * 0.25 metres of real surface for the tows to land at 5 mm. Anything
// that ships raw loft/extrude UVs (0..1 across a 30 mm blade, 0..1 along a 2 m
// halo) smears those 5 mm tows into 100:1 stripes — which is what made the halo
// read as a rope and the aero furniture read as brushed plastic.

// The tile itself is 50 tow crossings across `TOW_TILE` metres. A 2/2 twill's
// diagonal rib repeats every FOUR crossings, so the pattern a viewer actually
// sees has a pitch of 4 * TOW_TILE / 50. At 0.25 m that rib is 20 mm and the
// wing reads like a woven basket; real 3k pre-preg ribs at 7-9 mm.
const TOW_TILE = 0.115;
const WEAVE = {
  carbon: [4 * TOW_TILE, 8 * TOW_TILE],           // matches repeat (4, 8)
  carbonMatte: [3.4 * TOW_TILE, 3.4 * TOW_TILE],  // matches repeat (3.4, 3.4)
};

/**
 * Rewrite a lofted part's UVs in metres: u follows the ring perimeter, v the
 * distance travelled along the rows. Pass the same `sections` the loft was
 * built from. Cap vertices keep their (0.5, 0.5) — caps are end faces a few
 * millimetres across and never carry a readable weave.
 */
function loftUV(g, sections, tileU, tileV, closed = true) {
  const rows = sections.length, cols = sections[0].length;
  const colCount = closed ? cols + 1 : cols;
  const uv = g.getAttribute('uv');
  const perim = new Float32Array(colCount);
  for (let c = 1; c < colCount; c++) {
    let d = 0;
    for (let r = 0; r < rows; r++) d += sections[r][(c - 1) % cols].distanceTo(sections[r][c % cols]);
    perim[c] = perim[c - 1] + d / rows;
  }
  const along = new Float32Array(rows);
  for (let r = 1; r < rows; r++) {
    let d = 0;
    for (let c = 0; c < cols; c++) d += sections[r][c].distanceTo(sections[r - 1][c]);
    along[r] = along[r - 1] + d / cols;
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < colCount; c++) {
      const i = r * colCount + c;
      if (i < uv.count) uv.setXY(i, perim[c] / tileU, along[r] / tileV);
    }
  }
  uv.needsUpdate = true;
  return g;
}

/**
 * Triplanar UVs in metres for parts with no natural parameterisation (extruded
 * plates, boxes, louvres). Each vertex projects along the dominant axis of its
 * own normal, so a plate drawn in ZY gets (z, y) and a floor panel gets (x, z).
 * Seams only occur where the normal crosses 45 deg, i.e. on bevels, and the
 * weave is fine and stochastic enough that they do not read.
 */
function metricUV(g, tileU, tileV) {
  const pos = g.getAttribute('position');
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const nrm = g.getAttribute('normal');
  let uv = g.getAttribute('uv');
  if (!uv) {
    uv = new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2);
    g.setAttribute('uv', uv);
  }
  for (let i = 0; i < pos.count; i++) {
    const nx = Math.abs(nrm.getX(i)), ny = Math.abs(nrm.getY(i)), nz = Math.abs(nrm.getZ(i));
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (nx >= ny && nx >= nz) uv.setXY(i, z / tileU, y / tileV);
    else if (ny >= nz) uv.setXY(i, x / tileU, z / tileV);
    else uv.setXY(i, x / tileU, y / tileV);
  }
  uv.needsUpdate = true;
  return g;
}

/** metricUV for the matte-carbon bucket (the common case). */
const matteUV = (g) => metricUV(g, WEAVE.carbonMatte[0], WEAVE.carbonMatte[1]);
/** metricUV for the gloss-carbon bucket (wings, mirrors). */
const glossUV = (g) => metricUV(g, WEAVE.carbon[0], WEAVE.carbon[1]);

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
  const { profileN = 9, thickness = 0.085, camber = 0.09, tile = WEAVE.carbon } = o;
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
  loftUV(g, sections, tile[0], tile[1]);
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
function bladeGeometry(path, thickness, tile = WEAVE.carbonMatte) {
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
  loftUV(g, sections, tile[0], tile[1]);
  return g;
}

/**
 * Stack rings drawn in the XZ plane along +Y — vertical struts with a real
 * aerofoil section (halo pillar, rear-wing swan necks, roll-hoop blade).
 * Rings are supplied as [{z, x}] and reordered to (cos a, -sin a) winding.
 */
function verticalLoft(rows, tile = WEAVE.carbonMatte) {
  const sections = rows.map((row) =>
    row.ring.map((p) => new THREE.Vector3(p.x, row.y, p.z))
  );
  const g = loft(sections, { closed: true, caps: true });
  g.computeVertexNormals();
  loftUV(g, sections, tile[0], tile[1]);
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
  // Flat part: project UVs from XZ, in metres, so the weave does not smear.
  const uv = g.getAttribute('uv');
  const pos = g.getAttribute('position');
  const k = 1 / WEAVE.carbonMatte[0];
  for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) * k, pos.getZ(i) * k);
  uv.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}

/**
 * DIFFUSER — the whole rear underbody, which is most of what a chase camera
 * sees. Side walls that reach the plank, five strakes a side with progressive
 * height, a central keel over the gearbox, the trailing gurney, and the little
 * outboard "kick" fins on the wall tops.
 */
function buildDiffuser(D) {
  const parts = [];
  const strakes = D.strakes ? Math.max(4, D.strakes + 2) : 0;
  for (const side of [-1, 1]) {
    // Outer wall: follows the floor edge, kicks up over the exit, and hangs
    // below the floor to the plank so the exit reads as a real throat.
    const wall = plateGeometry([
      [1.500, 0.038], [2.448, 0.036], [2.448, 0.372], [2.300, 0.336],
      [2.120, 0.252], [1.900, 0.156], [1.680, 0.082], [1.540, 0.056],
    ], 0.020, { curveSegments: 2 });
    wall.translate(side * 0.500, 0, 0);
    parts.push(matteUV(wall));

    // Vertical strakes inside the throat.
    for (let i = 0; i < strakes; i++) {
      const f = i / Math.max(1, strakes - 1);
      const x = side * (0.086 + f * 0.372);
      const zStart = 1.760 + f * 0.130;
      const s = plateGeometry([
        [zStart, 0.048], [2.438, 0.046],
        [2.438, 0.352 - f * 0.055], [zStart, 0.092 + f * 0.030],
      ], 0.011);
      s.translate(x, 0, 0);
      parts.push(matteUV(s));
    }

    // Outboard kick fin on top of the wall — a real diffuser has two or three
    // of these and they catch the light from behind.
    if (D.extras) {
      for (let i = 0; i < 2; i++) {
        const fin = [];
        for (let k = 0; k <= 3; k++) {
          const t = k / 3;
          fin.push({
            x: side * (0.500 + 0.008 + t * 0.030),
            z: 2.180 + i * 0.130 + t * 0.070,
            y0: 0.276 + i * 0.052, y1: 0.318 + i * 0.052 + t * 0.010,
          });
        }
        parts.push(bladeGeometry(fin, 0.010));
      }
    }
  }

  // Central keel dividing the two tunnels, under the gearbox.
  const keel = plateGeometry([
    [1.640, 0.070], [2.440, 0.048], [2.440, 0.380], [2.140, 0.290], [1.780, 0.150],
  ], 0.026, { curveSegments: 2 });
  parts.push(matteUV(keel));

  // Trailing gurney across the diffuser exit.
  const gurney = new THREE.BoxGeometry(1.00, 0.032, 0.012);
  gurney.translate(0, 0.382, 2.436);
  parts.push(matteUV(gurney));
  return mergeGeometries(parts);
}

/**
 * REAR END — crash structure fairing, exhaust shroud and the FIA rain-light
 * housing. From behind, the tail was a thin dark slab: the crash structure had
 * no volume of its own and the rain light was a naked box floating on the
 * diffuser. This gives the tail a silhouette.
 */
function buildRearEnd(D) {
  const parts = [];

  // Crash-structure fairing: a flattened tube from the gearbox back to the tip,
  // sitting under the tapering engine cover.
  const rows = [];
  const stations = [
    { z: 1.940, hw: 0.108, yBot: 0.300, yTop: 0.470 },
    { z: 2.120, hw: 0.100, yBot: 0.302, yTop: 0.452 },
    { z: 2.300, hw: 0.088, yBot: 0.308, yTop: 0.430 },
    { z: 2.450, hw: 0.072, yBot: 0.318, yTop: 0.408 },
    { z: 2.492, hw: 0.052, yBot: 0.330, yTop: 0.392 },
  ];
  for (const s of stations) rows.push(bodySection(D.extras ? 16 : 10, { ...s, nTop: 3.0, nBot: 3.0 }));
  {
    const g = loft(rows, { closed: true, caps: true });
    g.computeVertexNormals();
    parts.push(loftUV(g, rows, WEAVE.carbonMatte[0], WEAVE.carbonMatte[1]));
  }

  // Rain-light housing: a black surround with the lens recessed into it.
  const box = new THREE.BoxGeometry(0.132, 0.168, 0.036);
  box.translate(0, 0.318, 2.472);
  parts.push(matteUV(box));

  // Rear-wing pylon fairing where the swan necks meet the crash structure.
  if (D.extras) {
    const fair = plateGeometry([
      [1.980, 0.462], [2.320, 0.452], [2.330, 0.510], [2.000, 0.520],
    ], 0.150, { curveSegments: 2 });
    parts.push(matteUV(fair));
  }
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

/**
 * FRONT WING — four cambered elements on a sculpted endplate.
 *
 * The whole recognisability of an F1 car from the front lives here, and it hangs
 * on one thing being right: **each element's leading edge must sit BEHIND and
 * ABOVE the previous element's trailing edge, with an open slot between them.**
 * Get the stagger wrong and the flaps hide inside the mainplane's chord
 * footprint; the wing then silhouettes as one flat slab no matter how many
 * elements you built. So the table below is authored as a ladder: `zLE` is the
 * root leading edge, `chord` shrinks going up the stack (progressive chord), and
 * the next element starts `chord * (1 - OVERLAP)` further back.
 *
 * Element 1 is full span. Elements 2-4 stop at the regulation neutral zone
 * (|x| < 0.125 m) so the central section really is a single plane, and their
 * inboard ends tuck against the nose flanks.
 *
 * Outboard, every element does three things at once: sweeps back, rises, and
 * ROLLS up into the endplate. That roll is the outwash device on a 2022-spec
 * wing — it is why the tips look like they are peeling upward.
 *
 * The whole assembly goes to `carbonMatte`. It is the largest near-flat carbon
 * area on the car and it faces the sky, so on the gloss `carbon` material (full
 * clearcoat lobe, envMapIntensity 1.5) it mirrors the whole hemisphere and reads
 * as one navy-blue slab no matter how many elements are underneath. Satin keeps
 * the weave and the slot shadows.
 * @returns {BufferGeometry}
 */
function buildFrontWing(D) {
  const parts = [];
  const hs = FW_HALF_SPAN;
  const NEUTRAL = 0.125;    // half-width of the mandated neutral central section

  const elements = [
    { zLE: -3.105, chord: 0.300, y: 0.046, aoa: 0.07, tipRise: 0.052, from: 0.000, sweep: 0.060, roll: 0.30 },
    { zLE: -2.868, chord: 0.268, y: 0.100, aoa: 0.23, tipRise: 0.070, from: NEUTRAL, sweep: 0.072, roll: 0.62 },
    { zLE: -2.652, chord: 0.238, y: 0.158, aoa: 0.38, tipRise: 0.084, from: NEUTRAL, sweep: 0.082, roll: 0.86 },
    { zLE: -2.456, chord: 0.208, y: 0.220, aoa: 0.54, tipRise: 0.094, from: NEUTRAL, sweep: 0.090, roll: 1.05 },
  ];

  const hsE = hs - 0.026;         // element tip, just inside the endplate
  const station = (e, x) => {
    const a = Math.abs(x) / hs;
    const b = THREE.MathUtils.clamp((Math.abs(x) - e.from) / (hsE - e.from || 1), 0, 1);
    return {
      x,
      zLE: e.zLE + Math.pow(b, 1.8) * e.sweep,
      y: e.y + Math.pow(b, 2.2) * e.tipRise,
      chord: e.chord * (1 - Math.pow(b, 2.4) * 0.26),
      aoa: e.aoa * (1 + b * 0.34),
      roll: Math.sign(x || 1) * Math.pow(smooth(0.70, 1.0, a), 1.3) * e.roll,
    };
  };
  for (const e of elements) {
    const steps = D.wingSteps;
    // Elements 2-4 are TWO separate spans with the nose between them. Bridging
    // them across the centreline would bury the upper flaps inside the nose
    // cone; a real car cuts them at the neutral-section boundary.
    const spans = e.from > 0
      ? [[-hsE, -e.from], [e.from, hsE]]
      : [[-hsE, hsE]];
    for (const [x0, x1] of spans) {
      const stations = [];
      for (let i = 0; i <= steps; i++) stations.push(station(e, x0 + (x1 - x0) * (i / steps)));
      parts.push(buildWingGeometry(stations, {
        profileN: D.wingN, thickness: 0.062, camber: 0.115, tile: WEAVE.carbonMatte,
      }));
    }
  }

  // ---- endplate ---------------------------------------------------------
  // Drawn in (z, y). The top edge follows the element staircase, the trailing
  // edge is the tallest point, and the bottom edge is the footplate line.
  const epOutline = [
    [-3.165, 0.008], [-2.860, 0.002], [-2.560, 0.008], [-2.330, 0.026],
    [-2.222, 0.062], [-2.196, 0.176], [-2.238, 0.292], [-2.330, 0.330],
    [-2.480, 0.318], [-2.720, 0.244], [-2.960, 0.152], [-3.130, 0.086],
  ];
  for (const side of [-1, 1]) {
    // The outboard face is not flat: it rolls out hard at the bottom (that is
    // the footplate tuck) and flicks out again at the top trailing corner.
    const g = plateGeometry(epOutline, 0.017, {
      curveSegments: D.extras ? 5 : 2,
      curl: (y, z) => side * (
        smooth(0.075, 0.005, y) * 0.052                        // footplate roll-out
        + smooth(0.190, 0.320, y) * smooth(-2.55, -2.22, z) * 0.062   // upper flick
      ),
    });
    g.translate(side * hs, 0, 0);
    parts.push(matteUV(g));

    // Footplate: a horizontal shelf curving outboard under the endplate. This
    // is the single most recognisable front-wing feature after the elements and
    // it was simply absent before.
    const foot = [];
    const fsteps = D.extras ? 7 : 4;
    for (let k = 0; k <= fsteps; k++) {
      const t = k / fsteps;
      const z = -3.120 + t * 0.900;
      foot.push({
        x: side * (hs + 0.008 + Math.pow(t, 1.7) * 0.054),
        z,
        y0: 0.006 + Math.pow(t, 2) * 0.014,
        y1: 0.026 + Math.pow(t, 1.4) * 0.042,
      });
    }
    parts.push(bladeGeometry(foot, 0.013));

    if (D.extras) {
      // Outboard diveplane, mounted on the endplate's outer face.
      const dive = [];
      for (let k = 0; k <= 5; k++) {
        const t = k / 5;
        dive.push({
          x: side * (hs + 0.016 + t * 0.046),
          zLE: -2.600 + t * 0.040,
          y: 0.198 + t * 0.030,
          chord: 0.150 - t * 0.040,
          aoa: 0.26 + t * 0.16,
          roll: side * t * 0.36,
        });
      }
      if (side < 0) dive.reverse();
      parts.push(buildWingGeometry(dive, {
        profileN: 5, thickness: 0.085, camber: 0.10, tile: WEAVE.carbonMatte,
      }));

      // Two outwash strakes hanging under the mainplane's outer third.
      for (let i = 0; i < 2; i++) {
        const st = [];
        for (let k = 0; k <= 4; k++) {
          const t = k / 4;
          st.push({
            x: side * (0.640 + i * 0.140 + t * 0.030),
            z: -3.010 + t * 0.300,
            y0: 0.012, y1: 0.052 + i * 0.006 + t * 0.026,
          });
        }
        parts.push(bladeGeometry(st, 0.010));
      }
    }
  }

  // ---- nose-to-mainplane pylons ----------------------------------------
  // Aerofoil-section struts, not slabs: they are in every head-on shot.
  for (const side of [-1, 1]) {
    const rows = [];
    const steps = D.extras ? 5 : 2;
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      rows.push({
        y: 0.058 + t * 0.150,
        ring: strutRing(D.extras ? 12 : 8, -2.940 + t * 0.070, 0.186 - t * 0.024, 0.032 - t * 0.007),
      });
    }
    const p = verticalLoft(rows);
    p.translate(side * 0.074, 0, 0);
    parts.push(p);
  }
  return mergeGeometries(parts);
}

/**
 * REAR WING — main plane, two beam-wing elements, sculpted endplates.
 * Split gloss / matte for the same reason as the front wing: big flat endplates
 * on a full clearcoat lobe mirror the sky and read brighter than the paint.
 * @returns {{gloss: BufferGeometry, matte: BufferGeometry}}
 */
function buildRearWing(D) {
  const parts = [];
  const matte = [];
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

  // Endplates. A 2022-spec plate wraps over the wing tip and rolls outward at
  // the top trailing corner; the lower half carries the louvre bank that vents
  // the tip vortex. Drawn in (z, y), extruded across X, then curled.
  const outline = [
    [2.008, 0.318], [2.320, 0.330], [2.520, 0.362], [2.556, 0.545],
    [2.548, 0.790], [2.512, 0.960], [2.430, 1.042], [2.256, 1.052],
    [2.070, 0.996], [1.996, 0.800], [1.984, 0.540],
  ];
  for (const side of [-1, 1]) {
    const g = plateGeometry(outline, 0.014, {
      curveSegments: D.extras ? 4 : 2,
      curl: (y, z) => side * (
        smooth(2.24, 2.56, z) * smooth(0.74, 1.04, y) * 0.046      // upper flick
        + smooth(0.44, 0.32, y) * 0.020                            // lower tuck
      ),
    });
    g.translate(side * hs, 0, 0);
    matte.push(matteUV(g));

    if (D.extras) {
      // Louvre bank: five gills raked back, standing proud of the outer face.
      for (let i = 0; i < 5; i++) {
        const l = new THREE.BoxGeometry(0.026, 0.013, 0.128);
        l.rotateX(0.40);
        l.translate(side * (hs + 0.016), 0.560 + i * 0.070, 2.430 - i * 0.014);
        matte.push(matteUV(l));
      }
      // Lower vertical strake on the inboard face, under the beam wing.
      const st = [];
      for (let k = 0; k <= 3; k++) {
        const t = k / 3;
        st.push({ x: side * (hs - 0.020 - t * 0.014), z: 2.120 + t * 0.280, y0: 0.330, y1: 0.400 + t * 0.026 });
      }
      matte.push(bladeGeometry(st, 0.010));
    }
  }

  // Swan-neck pylons: they hang the main plane from above, off the crash structure.
  for (const side of [-1, 1]) {
    const p = plateGeometry([
      [2.250, 0.470], [2.330, 0.470], [2.250, 0.700], [2.150, 0.790], [2.120, 0.782], [2.190, 0.660],
    ], 0.026, { curveSegments: 2 });
    p.translate(side * 0.098, 0, 0);
    matte.push(matteUV(p));
  }
  return { gloss: mergeGeometries(parts), matte: mergeGeometries(matte) };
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
    parts.push(glossUV(f));
  }
  return mergeGeometries(parts);
}

/**
 * HALO — teardrop hoop, central forward pylon, rear shoulder mounts.
 *
 * Three things make a halo read on screen and all three were weak before:
 *  1. HEIGHT, relative to the helmet. The hoop crown is y = 0.752 and its section
 *     tops out at 0.788; the helmet crown is 0.839. The hoop therefore crosses
 *     the helmet at about eyebrow level and the whole upper half of the head
 *     stands clear of it, which is what a head-on shot of a real car looks like.
 *     Level the two and the halo simply eats the driver.
 *  2. SECTION. It is a 34 x 60 mm teardrop, deep front-to-back and thin across.
 *     Swept with FRENET frames it twists with the curve's torsion; swept with an
 *     up-locked frame the deep axis stays vertical, which is what catches the
 *     highlight along the top and gives it a readable edge.
 *  3. UV SCALE. Raw loft UVs stretched the 5 mm weave into 100:1 bands, so the
 *     hoop looked like a rubber hose. `loftUV` puts the tows back at 5 mm.
 * The spline lives in `livery.js` because the coloured tip sleeve has to sit on
 * exactly the same curve.
 */
function buildHalo(D) {
  const parts = [];
  const ring = haloCurve();
  const { geometry, sections } = sweepUpLocked(ring, haloProfile(D.extras ? 16 : 9), D.arc);
  parts.push(loftUV(geometry, sections, WEAVE.carbonMatte[0], WEAVE.carbonMatte[1]));

  // Central forward pylon: a real aerofoil blade from the chassis top deck up to
  // the front of the hoop, leaning forward with it.
  const rows = [];
  const steps = D.extras ? 7 : 3;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const y = 0.398 + t * 0.358;
    rows.push({
      y,
      ring: strutRing(D.extras ? 14 : 8, -0.700 - t * 0.056, 0.150 - t * 0.036, 0.052 - t * 0.016),
    });
  }
  parts.push(verticalLoft(rows));

  // A small fairing where the pylon meets the hoop, so the joint is not a
  // straight intersection of two lofts.
  if (D.extras) {
    const collar = new THREE.SphereGeometry(0.038, 12, 8);
    collar.scale(0.72, 0.80, 1.55);
    collar.translate(0, 0.738, -0.750);
    parts.push(matteUV(collar));
  }

  // Rear halo mounts into the tub shoulders: a bracket, not a cube.
  for (const side of [-1, 1]) {
    const m = plateGeometry([
      [0.132, 0.452], [0.284, 0.470], [0.286, 0.560], [0.180, 0.556], [0.126, 0.520],
    ], 0.052, { curveSegments: 2 });
    m.translate(side * 0.348, 0, 0);
    parts.push(matteUV(m));
    const boss = new THREE.CylinderGeometry(0.026, 0.030, 0.052, D.extras ? 12 : 6);
    boss.rotateZ(Math.PI / 2);
    boss.translate(side * 0.348, 0.512, 0.216);
    parts.push(matteUV(boss));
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
  const collar = new THREE.TorusGeometry(0.108, 0.028, Math.max(4, seg >> 1), seg);
  collar.rotateX(Math.PI / 2 - 0.22);
  collar.translate(0, 0.598, -0.016);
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

/** Helmet centre, in car-local space. The crown must clear the halo hoop. */
const HELMET_C = new THREE.Vector3(0, 0.690, -0.196);
const HELMET_R = 0.142;

/**
 * Helmet shell. The sphere keeps THREE's own spherical unwrap, because
 * `livery.helmetTexture()` is authored directly against it: u = phi/2pi with the
 * seam at the BACK, v = 1 at the crown. The helmet is rotated so phi = pi lands
 * dead ahead (-Z), which is what puts the visor aperture over the eyes.
 *
 * The aero fin and chin bar are merged in, with their UVs pinned into the flat
 * strip the texture reserves at v < HELMET_UV_SPARE — so the whole helmet is one
 * mesh sharing one per-driver material and costs no extra draw call.
 */
function buildHelmetShell(D) {
  const seg = D.extras ? 24 : 12;
  const helmet = new THREE.SphereGeometry(HELMET_R, seg, Math.max(8, seg - 6));
  // Scale BEFORE the quarter turn, so the long axis (1.12) ends up front-to-back
  // rather than across the driver's ears.
  helmet.scale(1.12, 1.05, 1.0);
  // SphereGeometry puts u = 0.5 (phi = pi) at +X; a quarter turn about +Y swings
  // it to -Z, so the painted visor aperture lands over the eyes and the texture
  // seam ends up at the back of the helmet where nothing can see it.
  helmet.rotateY(Math.PI / 2);
  helmet.translate(HELMET_C.x, HELMET_C.y, HELMET_C.z);
  const parts = [helmet];

  if (D.extras) {
    const pin = (g) => {
      const uv = g.getAttribute('uv');
      for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.5, HELMET_UV_SPARE * 0.5);
      uv.needsUpdate = true;
      return g;
    };
    // Aero fin along the crown.
    const fin = new THREE.BoxGeometry(0.015, 0.032, 0.168);
    fin.rotateX(-0.10);
    fin.translate(0, 0.830, -0.156);
    parts.push(pin(fin));
    // Chin bar / lower air intake.
    const chin = new THREE.BoxGeometry(0.150, 0.048, 0.046);
    chin.translate(0, 0.618, -0.330);
    parts.push(pin(chin));
  }
  return mergeGeometries(parts);
}

/**
 * Tinted visor, cut from the same sphere the helmet texture is painted for.
 * Kept SMALL and inside the painted aperture on purpose: `materials.glass` is a
 * double-sided, depth-write-off, 55%-opacity iridescent shader, so a wide patch
 * of it stops being a visor and becomes a translucent teal dome over the whole
 * head. The texture paints the visor band underneath, so the glass only has to
 * add the reflection.
 */
function buildVisor(D) {
  const seg = D.extras ? 24 : 12;
  const g = new THREE.SphereGeometry(
    HELMET_R * 1.012, seg, Math.max(8, seg - 6),
    Math.PI * 0.685, Math.PI * 0.630, Math.PI * 0.415, Math.PI * 0.190,
  );
  g.scale(1.12, 1.05, 1.0);
  g.rotateY(Math.PI / 2);
  g.translate(HELMET_C.x, HELMET_C.y, HELMET_C.z);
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
        x: side * (0.330 + t * 0.232), zLE: -0.404 - t * 0.010,
        y: 0.588 + t * 0.008, chord: 0.115, aoa: 0.06,
      });
    }
    if (side < 0) stalk.reverse();
    parts.push(buildWingGeometry(stalk, { profileN: 4, thickness: 0.12, camber: 0.02 }));

    const pod = bodyLoft([
      { z: -0.454, x: side * 0.568, hw: 0.026, yTop: 0.626, yBot: 0.572, nTop: 3, nBot: 3 },
      { z: -0.412, x: side * 0.574, hw: 0.036, yTop: 0.636, yBot: 0.564, nTop: 4, nBot: 4 },
      { z: -0.366, x: side * 0.574, hw: 0.036, yTop: 0.636, yBot: 0.564, nTop: 5, nBot: 5 },
      { z: -0.352, x: side * 0.572, hw: 0.032, yTop: 0.632, yBot: 0.568, nTop: 5, nBot: 5 },
    ], D.extras ? 14 : 8, { tile: WEAVE.carbon });
    parts.push(pod);
  }
  return mergeGeometries(parts);
}

function buildMirrorGlass() {
  const parts = [];
  for (const side of [-1, 1]) {
    const g = new THREE.PlaneGeometry(0.066, 0.062);
    g.rotateY(Math.PI);
    g.translate(side * 0.574, 0.600, -0.346);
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
      parts.push(matteUV(g));
    }
    // Sidepod exit gills.
    for (let i = 0; i < 4; i++) {
      const t = i / 3;
      const z = 1.180 + t * 0.290;
      const st = stationAt(POD, z);
      const g = new THREE.BoxGeometry(0.007, 0.022, 0.070);
      g.rotateZ(side * 0.30);
      g.translate(side * (st.x + st.hw * 0.72), st.yTop - 0.050, z);
      parts.push(matteUV(g));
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
    parts.push(matteUV(root));
    // Rear crash-structure side fairings / rear suspension roots.
    const rear = plateGeometry([[1.860, 0.300], [2.140, 0.320], [2.140, 0.420], [1.860, 0.430]], 0.034);
    rear.translate(side * 0.110, 0, 0);
    parts.push(matteUV(rear));
  }
  if (D.extras) {
    // Nose camera pods.
    for (const side of [-1, 1]) {
      const cam = new THREE.BoxGeometry(0.050, 0.045, 0.090);
      cam.translate(side * 0.130, 0.300, -2.180);
      parts.push(matteUV(cam));
      const stalk = new THREE.BoxGeometry(0.018, 0.070, 0.030);
      stalk.translate(side * 0.130, 0.255, -2.180);
      parts.push(matteUV(stalk));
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

    // Exposed carbon aero. Which bucket a panel lands in is a LOOK decision, not
    // a naming one: `carbon` is a full clearcoat lobe at envMapIntensity 1.5, so
    // any large, near-flat, sky-facing panel put there mirrors the whole
    // hemisphere and reads as a uniform navy slab. That is what made the front
    // wing look like one plate even after it grew four elements and slot gaps.
    // Sky-facing panels -> `carbonMatte`; edge-on panels keep the gloss.
    add('carbonMatte', buildFrontWing(D));
    const rw = buildRearWing(D);
    add('carbon', rw.gloss);
    add('carbonMatte', rw.matte);
    add('carbon', buildMirrors(D));

    // Matte carbon underbody and furniture.
    add('carbonMatte', buildFloor(D));
    add('carbonMatte', buildDiffuser(D));
    add('carbonMatte', buildRearEnd(D));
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
    // `helmet` is not part of the materials.js bundle: CarModel attaches a
    // per-driver material under that key, so the geometry stays shared and the
    // helmet still costs zero extra draw calls.
    add('helmet', buildHelmetShell(D));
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

    // FIA rain light: the lens sits recessed in the housing that buildRearEnd
    // puts on the crash structure, plus the two mandatory diffuser-edge lights.
    const light = new THREE.BoxGeometry(0.100, 0.134, 0.030);
    light.translate(0, 0.318, 2.482);
    add('rainLight', light);
    for (const side of [-1, 1]) {
      const l = new THREE.BoxGeometry(0.056, 0.056, 0.022);
      l.translate(side * 0.436, 0.330, 2.442);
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
    // Helmets are per DRIVER, not per team, so the bundle cannot bake one. The
    // key is added here; `materials.dispose()` walks its own values and will
    // dispose it with the rest.
    this.materials.helmet = createHelmetMaterial(entry.team, entry.driver);

    const { buckets, drsFlap } = buildChassisGeometry(this.detail);
    this.bodyMeshes = [];
    for (const [matName, geo] of buckets) {
      const mat = this.materials[matName] ?? this.materials.carbon;
      const m = new THREE.Mesh(geo, mat);
      // Glass (visor, camera lenses) and the rain light are transparent or tiny
      // and sit inside the silhouette the body already casts, so they only cost
      // a draw call per shadow cascade per car.
      m.castShadow = matName !== 'glass' && matName !== 'rainLight';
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
