/**
 * APEX GP — circuit geometry and the track sampling API.
 *
 * "Vallonde International" is an original 5.7 km Grand Prix layout with the
 * character of Spa / Silverstone / Suzuka: a long pit straight, a plunge into a
 * compression followed by a steep uphill sweep, a 700 m back straight, a banked
 * right-hander and a slow-corner sector.
 *
 * The layout is authored as a closed polygon of named corner vertices, each
 * rounded with a tangent circular fillet — exactly how a real layout is drawn —
 * so the loop always closes and every corner has a plausible radius. That
 * polyline is resampled at a fixed arc-length step into `samples[]`, which is
 * THE source of truth for physics, AI, cameras, HUD and environment placement.
 *
 * COORDINATES: metres, +Y up, right-handed. For a sample, `tangent` is the
 * direction of travel, `right` = tangent x up (the driver's right hand), `s` is
 * arc length in metres from the start/finish line, and `curvature` is positive
 * when the track turns right.
 *
 * CROSS-SLOPE. The surface height at a lateral offset is
 *     dy = -|lateral| / halfWidth * CROWN + banking * lateral * 0.5
 * `banking` is NEGATIVE in a right-hand corner, so the outside edge rises.
 * `environment.js` duplicates this expression for the run-off apron and the
 * carved terrain — keep the two in step.
 *
 * PUBLIC API — see CONTRACT.md §3. Everything the old API promised still holds;
 * `widthAt`, `surfaceAt`, `corners`, `cornerAt`, `brakingAt`, `speedAt`,
 * `elevationAt` and `gradientAt` are additions.
 */

import * as THREE from 'three';
import { assets } from '../core/assets.js';
import {
  asphalt, kerbStripe, paintedLine, concrete, grass,
  mapsToMaterial, setRepeat, cloneMaps,
} from '../textures/procedural.js';
import { clamp, lerp, smoothstep, makeRng, hashSeed } from '../core/rng.js';

const UP = new THREE.Vector3(0, 1, 0);

/** Track crown: the drop from the centreline to the edge, in metres. */
const CROWN = 0.10;

/**
 * The layout. Order = direction of travel; the loop closes from the last entry
 * back to the first, and that closing leg is the pit straight.
 *
 *   r        fillet radius, metres (the corner's geometric radius)
 *   y        elevation of the corner, metres
 *   width    FULL racing-surface width through the corner, metres (12 - 15.2)
 *   bank     banking in degrees, positive = banked into the corner
 *   kerb     'none' | 'standard' | 'apex' | 'negative'
 *   sausage  add sausage kerbs on the exit
 */
const LAYOUT = [
  { name: 'Ascari',       x: 1080, z:   24, y:  6, r:  72, width: 14.6, kerb: 'standard' },
  { name: 'Grand Courbe', x: 1296, z:  240, y: 17, r: 228, width: 15.2, bank: 2.4, kerb: 'apex', negative: true },
  { name: 'Le Sommet',    x: 1344, z:  516, y: 27, r: 108, width: 14.0, bank: 1.8, kerb: 'standard' },
  { name: 'Belvedere',    x: 1176, z:  708, y: 29, r: 240, width: 15.2, bank: 2.2, kerb: 'apex' },
  { name: 'Epingle',      x: 1224, z:  948, y: 26, r:  50, width: 12.6, kerb: 'standard', sausage: true },
  { name: 'La Cuvette',   x: 1020, z: 1032, y:  0, r: 360, width: 15.2, kerb: 'apex' },
  { name: 'Raidillon',    x:  912, z: 1236, y: 22, r: 132, width: 13.6, bank: 3.0, kerb: 'standard' },
  { name: 'Le Toit',      x:  996, z: 1452, y: 34, r: 130, width: 13.8, bank: 2.0, kerb: 'standard' },
  { name: 'Renault',      x:  300, z: 1596, y: 27, r:  45, width: 12.4, kerb: 'standard', sausage: true },
  { name: 'Bosquet',      x:  120, z: 1300, y: 22, r: 144, width: 13.8, bank: 1.6, kerb: 'standard' },
  { name: 'Le Bol',       x: -168, z: 1236, y: 15, r: 130, width: 14.4, bank: 5.0, kerb: 'standard' },
  { name: 'Farine',       x: -120, z:  996, y: 11, r: 150, width: 14.6, bank: 1.6, kerb: 'apex' },
  { name: 'Chicane Nord', x: -330, z:  900, y: 13, r:  32, width: 12.4, kerb: 'standard' },
  { name: 'Chicane Sud',  x: -300, z:  760, y: 14, r:  38, width: 12.6, kerb: 'standard', sausage: true },
  { name: 'Les Combes',   x: -480, z:  576, y: 18, r: 168, width: 14.4, bank: 1.8, kerb: 'standard' },
  { name: 'Blanchard',    x: -396, z:  276, y: 15, r: 216, width: 15.0, bank: 1.4, kerb: 'apex', negative: true },
  { name: 'La Source',    x: -216, z:   60, y: 10, r:  92, width: 14.2, kerb: 'standard' },
  { name: 'Kink',         x:   60, z:  -34, y:  8, r: 620, width: 15.2, kerb: 'none' },
];

/** Which corner the start/finish line sits in front of, and by how far. */
const START_CORNER = 0;
const START_BEFORE = 700;

export const TRACK_WIDTH = 15.2;        // widest racing surface (= 2 * halfWidth)
const SAMPLE_STEP = 2.0;                // metres between stored samples
const VERGE = 1.10;                     // paved shoulder outside halfWidth
const KERB_TILE = 4.0;                  // metres per kerbStripe tile (worldSize)

// ---------------------------------------------------------------------------
// Layout solving
// ---------------------------------------------------------------------------

/**
 * Rounds every vertex of a closed polygon with a tangent circular fillet and
 * returns a dense polyline. `owner[i]` is the LAYOUT index whose arc produced
 * point i, or -1 on the straights between them. Radii are clamped so
 * neighbouring fillets can never overlap.
 */
function filletPolygon(verts) {
  const n = verts.length;

  const corners = verts.map((cur, i) => {
    const prev = verts[(i - 1 + n) % n];
    const next = verts[(i + 1) % n];
    const inDir = new THREE.Vector2(cur.x - prev.x, cur.z - prev.z);
    const outDir = new THREE.Vector2(next.x - cur.x, next.z - cur.z);
    const lenIn = inDir.length(), lenOut = outDir.length();
    inDir.divideScalar(lenIn); outDir.divideScalar(lenOut);

    const turn = Math.acos(clamp(inDir.x * outDir.x + inDir.y * outDir.y, -1, 1));
    let radius = cur.r;
    let tan = radius * Math.tan(turn / 2);
    const maxT = Math.min(lenIn, lenOut) * 0.46;
    if (tan > maxT) { tan = maxT; radius = tan / Math.tan(Math.max(turn, 1e-4) / 2); }

    const start = new THREE.Vector2(cur.x, cur.z).addScaledVector(inDir, -tan);
    const end = new THREE.Vector2(cur.x, cur.z).addScaledVector(outDir, tan);
    // In the (x, z) plane a positive cross product means the path turns to the
    // driver's right, which is also the sign convention for `curvature`.
    const sign = inDir.x * outDir.y - inDir.y * outDir.x >= 0 ? 1 : -1;
    const perp = new THREE.Vector2(-inDir.y, inDir.x).multiplyScalar(sign);
    const centre = start.clone().addScaledVector(perp, radius);
    const a0 = Math.atan2(start.y - centre.y, start.x - centre.x);
    const a1 = Math.atan2(end.y - centre.y, end.x - centre.x);
    let sweep = a1 - a0;
    while (sweep > Math.PI) sweep -= Math.PI * 2;
    while (sweep < -Math.PI) sweep += Math.PI * 2;
    return { cur, start, end, centre, radius, a0, sweep, turn, side: sign };
  });

  const pts = [], owner = [];
  for (let i = 0; i < n; i++) {
    const c = corners[i];
    const steps = Math.max(6, Math.ceil((Math.abs(c.sweep) * c.radius) / 4));
    for (let k = 0; k <= steps; k++) {
      const a = c.a0 + c.sweep * (k / steps);
      pts.push(new THREE.Vector2(c.centre.x + Math.cos(a) * c.radius, c.centre.y + Math.sin(a) * c.radius));
      owner.push(i);
    }
    const nx = corners[(i + 1) % n];
    const segLen = c.end.distanceTo(nx.start);
    const straightSteps = Math.max(1, Math.ceil(segLen / 10));
    for (let k = 1; k < straightSteps; k++) {
      const t = k / straightSteps;
      pts.push(new THREE.Vector2(lerp(c.end.x, nx.start.x, t), lerp(c.end.y, nx.start.y, t)));
      owner.push(-1);
    }
  }
  // Cumulative polyline length — the arcs are sampled far more densely than the
  // straights, so index is a useless proxy for distance.
  const cum = new Float32Array(pts.length + 1);
  for (let i = 1; i <= pts.length; i++) cum[i] = cum[i - 1] + pts[i - 1].distanceTo(pts[i % pts.length]);
  return { pts, owner, corners, cum, perimeter: cum[pts.length] };
}

/** Circular 1-D blur over `arr`, `radius` samples wide, `passes` times. */
function smoothLoop(arr, radius, passes = 1) {
  const n = arr.length;
  let src = arr;
  for (let p = 0; p < passes; p++) {
    const out = new Float32Array(n);
    let acc = 0;
    for (let k = -radius; k <= radius; k++) acc += src[((k % n) + n) % n];
    const inv = 1 / (radius * 2 + 1);
    for (let i = 0; i < n; i++) {
      out[i] = acc * inv;
      acc += src[(i + radius + 1) % n] - src[((i - radius) % n + n) % n];
    }
    src = out;
  }
  return src;
}

// ---------------------------------------------------------------------------
// Procedural textures owned by this module
// ---------------------------------------------------------------------------

function makeCanvas(w, h) {
  const c = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
  c.width = w; c.height = h;
  return c;
}

/**
 * Large-scale asphalt "story" mask, mapped in WORLD XZ so it never lines up
 * with the track's own UVs.
 *   R = tar snakes (crack-sealant lines)   G = resurfacing patches   B = tone
 * 48 m of world per tile.
 */
export const DETAIL_WORLD_SIZE = 48;

function asphaltDetailTexture() {
  // 2048 over 48 m = 23 mm per pixel, which is the coarsest tile that can hold
  // a 50 mm crack seal without filtering it into a 20 cm smudge.
  const S = 2048;
  const cv = makeCanvas(S, S);
  const g = cv.getContext('2d');
  const rng = makeRng(hashSeed('track/detail'));

  const PX = S / DETAIL_WORLD_SIZE;           // pixels per metre
  const m = (metres) => metres * PX;

  g.fillStyle = '#000060';
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'lighter';

  // Draw every element nine times so the tile wraps seamlessly.
  const wrap = (fn) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        g.save(); g.translate(dx * S, dy * S); fn(); g.restore();
      }
    }
  };

  // B — smooth macro tone drift.
  for (let i = 0; i < 70; i++) {
    const x = rng() * S, y = rng() * S, r = rng.range(m(3.3), m(14));
    const a = rng.range(0.05, 0.30);
    wrap(() => {
      const grd = g.createRadialGradient(x, y, 0, x, y, r);
      grd.addColorStop(0, `rgba(0,0,255,${a})`);
      grd.addColorStop(1, 'rgba(0,0,255,0)');
      g.fillStyle = grd;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    });
  }

  // G — resurfaced patches: soft-edged slabs at shallow angles.
  try { g.filter = `blur(${Math.round(m(0.14))}px)`; } catch { /* older canvas */ }
  for (let i = 0; i < 16; i++) {
    const x = rng() * S, y = rng() * S;
    const w = rng.range(m(7), m(24)), h = rng.range(m(4), m(12));
    const rot = rng.range(-0.5, 0.5);
    const a = rng.range(0.35, 0.85);
    wrap(() => {
      g.save();
      g.translate(x, y); g.rotate(rot);
      g.fillStyle = `rgba(0,255,0,${a})`;
      g.fillRect(-w / 2, -h / 2, w, h);
      g.restore();
    });
  }
  try { g.filter = 'none'; } catch { /* ignore */ }

  // R — CRACK SEAL. A crack in a bound layer is a nearly straight fracture: it
  // propagates along the stress field, not at random. The old walk turned up to
  // 48 deg per SEGMENT (~20-45 deg per metre) and drew 5-8 cm-wide loops and
  // figure-eights, which is what made the tarmac look doodled on in biro.
  // Cap the turn at 5 deg/m, run the cracks long and straight, and keep them at
  // the real 40-90 mm sealant width.
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const MAX_TURN_PER_M = (5 * Math.PI) / 180;
  for (let i = 0; i < 15; i++) {
    let x = rng() * S, y = rng() * S;
    // Cracks reflect off the paving grid, so start them near an axis.
    let dir = (rng() < 0.55 ? 0 : Math.PI / 2) + rng.range(-0.5, 0.5) + (rng() < 0.5 ? 0 : Math.PI);
    const segs = rng.int(5, 11);
    const path = [[x, y]];
    for (let k = 0; k < segs; k++) {
      const lenM = rng.range(2.2, 5.5);
      dir += rng.range(-1, 1) * MAX_TURN_PER_M * lenM;
      x += Math.cos(dir) * m(lenM); y += Math.sin(dir) * m(lenM);
      path.push([x, y]);
    }
    const lw = rng.range(m(0.040), m(0.090));
    const a = rng.range(0.50, 0.92);
    wrap(() => {
      g.strokeStyle = `rgba(255,0,0,${a})`;
      g.lineWidth = lw;
      g.beginPath();
      g.moveTo(path[0][0], path[0][1]);
      // Straight segments with rounded joints — a quadratic through the
      // midpoints rounds a 5 deg kink into a curve and reads as a snake.
      for (let k = 1; k < path.length; k++) g.lineTo(path[k][0], path[k][1]);
      g.stroke();
    });
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 4 x 5 atlas of painted starting-grid boxes, one per grid slot, drawn as worn
 * paint on transparent. Each cell covers GRID_BOX_W x GRID_BOX_L metres, and
 * v = 0 is the AHEAD end of the cell (the texture is used with flipY = false).
 *
 * Grid paint is an OUTLINE, never a fill: a filled 2 x 6 m rectangle at 0.9
 * albedo reads as a sheet of A4 dropped on the road. It is also the most abused
 * paint on the circuit — twenty cars sit on it, dump the clutch on it and drop
 * rubber on it — so the alpha is punched through with scuffs and the ink is a
 * grey-white, not white.
 */
const GRID_COLS = 4, GRID_ROWS = 5;
const GRID_BOX_W = 3.4, GRID_BOX_L = 8.4;
const GRID_PPM = 64;                    // atlas pixels per metre

function gridBoxAtlas() {
  const CW = Math.round(GRID_BOX_W * GRID_PPM), CH = Math.round(GRID_BOX_L * GRID_PPM);
  const cv = makeCanvas(CW * GRID_COLS, CH * GRID_ROWS);
  const g = cv.getContext('2d');
  const P = GRID_PPM;
  const rng = makeRng(hashSeed('track/gridbox'));

  const BOX_W = 2.0, BOX_L = 6.0;       // painted box, metres
  const AHEAD = 2.0;                    // stop line, metres ahead of the slot

  for (let i = 0; i < 20; i++) {
    const cx = (i % GRID_COLS) * CW, cy = Math.floor(i / GRID_COLS) * CH;
    g.save();
    g.translate(cx, cy);
    g.beginPath(); g.rect(0, 0, CW, CH); g.clip();

    const x0 = (CW - BOX_W * P) / 2;
    const y0 = (GRID_BOX_L / 2 - AHEAD) * P;      // front edge of the box
    const y1 = y0 + BOX_L * P;                    // rear (open) end

    g.strokeStyle = 'rgba(222,220,208,0.94)';
    g.lineJoin = 'miter';
    g.lineCap = 'butt';

    // 15 cm outline, open at the rear: two flanks and the stop line.
    g.lineWidth = 0.15 * P;
    g.beginPath();
    g.moveTo(x0, y1); g.lineTo(x0, y0);
    g.lineTo(x0 + BOX_W * P, y0); g.lineTo(x0 + BOX_W * P, y1);
    g.stroke();

    // 10 cm lateral start bar, stubbing out past each front corner.
    g.lineWidth = 0.10 * P;
    g.beginPath();
    g.moveTo(x0 - 0.55 * P, y0); g.lineTo(x0, y0);
    g.moveTo(x0 + BOX_W * P, y0); g.lineTo(x0 + (BOX_W + 0.55) * P, y0);
    g.stroke();

    // Position number, painted ahead of the box and read from behind.
    g.fillStyle = 'rgba(222,220,208,0.90)';
    g.font = `700 ${Math.round(1.30 * P)}px Helvetica, Arial, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(i + 1), CW / 2, y0 - 1.05 * P);

    // WEAR. Punch the alpha out where tyres, kerosene and rubber have taken the
    // paint off, so the outline is broken and grubby rather than freshly masked.
    g.globalCompositeOperation = 'destination-out';
    for (let k = 0; k < 260; k++) {
      const bx = rng() * CW, by = rng() * CH;
      const r = rng.range(0.02, 0.13) * P;
      g.fillStyle = `rgba(0,0,0,${rng.range(0.25, 0.85)})`;
      g.beginPath(); g.ellipse(bx, by, r, r * rng.range(0.5, 2.0), rng() * 3.14, 0, Math.PI * 2); g.fill();
    }
    // Two tyre-width scrub bands across the box: this is where the rear tyres
    // sit and spin up, and the paint there is simply gone.
    for (const off of [-0.62, 0.62]) {
      const bx = CW / 2 + off * P * 1.0;
      const grd = g.createLinearGradient(0, y0 + 2.6 * P, 0, y1);
      grd.addColorStop(0, 'rgba(0,0,0,0)');
      grd.addColorStop(0.5, 'rgba(0,0,0,0.55)');
      grd.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grd;
      g.fillRect(bx - 0.20 * P, y0 + 2.6 * P, 0.40 * P, y1 - y0 - 2.6 * P);
    }
    g.globalCompositeOperation = 'source-over';
    g.restore();
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;                     // v = 0 is the top of the cell = ahead
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------

export class Circuit {
  constructor(opts = {}) {
    this.halfWidth = (opts.width ?? TRACK_WIDTH) / 2;
    this.group = new THREE.Group();
    this.group.name = 'Circuit';
    this.samples = [];
    this.corners = [];
    this.length = 0;
    this.drsZones = [];
    this._grid = new Map();
    this._built = false;
  }

  // -- construction ---------------------------------------------------------

  build() {
    if (this._built) return this.group;
    this._buildPath();
    this._computeRacingLine();
    this._computeSpeedProfile();
    this._findDrsZones();
    this.group.add(this._buildRoad());
    this.group.add(this._buildKerbs());
    this.group.add(this._buildLines());
    this.group.add(this._buildStartLine());
    this._built = true;
    return this.group;
  }

  _buildPath() {
    const { pts, owner, corners, cum, perimeter } = filletPolygon(LAYOUT);

    // Dense polyline -> closed centripetal spline: rounds the arc/straight
    // junctions into something like a transition spiral.
    const ctrl = pts.map((p) => new THREE.Vector3(p.x, 0, p.y));
    const curve = new THREE.CatmullRomCurve3(ctrl, true, 'centripetal', 0.5);
    this.curve = curve;

    // Uniform arc-length resampling.
    const probe = 12000;
    const raw = [];
    let total = 0;
    let prev = curve.getPoint(0);
    raw.push({ s: 0, p: prev.clone() });
    for (let i = 1; i <= probe; i++) {
      const p = curve.getPoint(i / probe);
      total += p.distanceTo(prev);
      raw.push({ s: total, p: p.clone() });
      prev = p;
    }
    this.length = total;

    const count = Math.floor(total / SAMPLE_STEP);
    this.step = total / count;
    const samples = new Array(count);
    let ri = 0;
    for (let i = 0; i < count; i++) {
      const s = i * this.step;
      while (ri < raw.length - 2 && raw[ri + 1].s < s) ri++;
      const a = raw[ri], b = raw[ri + 1];
      const t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
      samples[i] = {
        s,
        position: a.p.clone().lerp(b.p, t),
        tangent: new THREE.Vector3(),
        right: new THREE.Vector3(),
        up: new THREE.Vector3(0, 1, 0),
        curvature: 0, banking: 0, racing: 0,
        width: this.halfWidth, corner: -1,
      };
    }

    this._assignCorners(samples, pts, owner, cum, perimeter);
    this._buildElevation(samples, corners);
    this._buildFrames(samples);
    this._buildWidthAndBanking(samples, corners);

    this.samples = samples;
    this._rotateStart(corners);
    this._buildCornerTable(corners);
    this._buildSpatialIndex();

    this.sectorLengths = [this.length / 3, this.length / 3, this.length / 3];
    this.sectorStarts = [0, this.length / 3, (2 * this.length) / 3];
  }

  /**
   * Tag every sample with the LAYOUT corner it belongs to. The spline and the
   * source polyline share a parametrisation to within a fraction of a percent,
   * so a proportional guess refined by a short local search is exact enough.
   */
  _assignCorners(samples, pts, owner, cum, perimeter) {
    const m = pts.length;
    const n = samples.length;
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      // Walk the polyline in step with arc length, then refine locally.
      const want = (i / n) * perimeter;
      while (cursor < m - 1 && cum[cursor + 1] < want) cursor++;
      const guess = cursor;
      let best = guess, bestD = Infinity;
      for (let d = -20; d <= 20; d++) {
        const j = ((guess + d) % m + m) % m;
        const dx = pts[j].x - samples[i].position.x;
        const dz = pts[j].y - samples[i].position.z;
        const dd = dx * dx + dz * dz;
        if (dd < bestD) { bestD = dd; best = j; }
      }
      samples[i].corner = owner[best];
    }
  }

  /**
   * Elevation is a piecewise-linear profile through the corner elevations,
   * blurred over ~60 m of arc length. That keeps the authored gradients but
   * rounds crests and compressions the way earth-moving actually does.
   */
  _buildElevation(samples, corners) {
    const n = samples.length;
    // Arc position of each corner = the midpoint of the samples it owns.
    const keyS = new Array(LAYOUT.length).fill(0);
    const keyY = new Array(LAYOUT.length).fill(0);
    for (let c = 0; c < LAYOUT.length; c++) {
      let first = -1, last = -1;
      for (let i = 0; i < n; i++) if (samples[i].corner === c) { if (first < 0) first = i; last = i; }
      // A corner too short to own a sample falls back to a proportional guess.
      keyS[c] = first < 0 ? (c / LAYOUT.length) * this.length : ((first + last) / 2) * this.step;
      keyY[c] = LAYOUT[c].y;
    }
    void corners;

    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = i * this.step;
      // Find the bracketing pair of corner keys on the circle.
      let a = LAYOUT.length - 1;
      for (let c = 0; c < LAYOUT.length; c++) if (keyS[c] <= s) a = c;
      const b = (a + 1) % LAYOUT.length;
      let span = keyS[b] - keyS[a];
      if (span <= 0) span += this.length;
      let d = s - keyS[a];
      if (d < 0) d += this.length;
      raw[i] = lerp(keyY[a], keyY[b], clamp(d / span, 0, 1));
    }

    const blurred = smoothLoop(raw, Math.round(30 / this.step), 3);
    for (let i = 0; i < n; i++) samples[i].position.y = blurred[i];
  }

  _buildFrames(samples) {
    const n = samples.length;
    for (let i = 0; i < n; i++) {
      const p0 = samples[(i - 1 + n) % n].position;
      const p1 = samples[(i + 1) % n].position;
      samples[i].tangent.subVectors(p1, p0).normalize();
    }
    const k = new Float32Array(n);
    const tmp = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      samples[i].right.crossVectors(samples[i].tangent, UP).normalize();
      const tPrev = samples[(i - 1 + n) % n].tangent;
      const tNext = samples[(i + 1) % n].tangent;
      tmp.subVectors(tNext, tPrev).divideScalar(2 * this.step);
      k[i] = tmp.dot(samples[i].right);
    }
    // Finite differences are noisy, and a real corner has a transition in and
    // out of the constant-radius arc — a ~24 m blur delivers both.
    const ks = smoothLoop(k, Math.round(6 / this.step), 2);
    for (let i = 0; i < n; i++) samples[i].curvature = ks[i];
  }

  _buildWidthAndBanking(samples, corners) {
    const n = samples.length;
    const halfRaw = new Float32Array(n);
    const bankRaw = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const ci = samples[i].corner;
      const spec = ci >= 0 ? LAYOUT[ci] : null;
      halfRaw[i] = (spec?.width ?? TRACK_WIDTH) / 2;

      const k = samples[i].curvature;
      // Default: gentle drainage camber that leans with the corner. A corner
      // flagged `bank` overrides it with real banking.
      let banking = -clamp(k * 8, -0.075, 0.075);
      if (spec?.bank) {
        const authored = 2 * Math.tan((spec.bank * Math.PI) / 180);
        const side = corners[ci].side;
        banking = -side * authored;
      }
      bankRaw[i] = banking;
    }

    const halfS = smoothLoop(halfRaw, Math.round(26 / this.step), 3);
    const bankS = smoothLoop(bankRaw, Math.round(34 / this.step), 3);
    for (let i = 0; i < n; i++) {
      samples[i].width = Math.min(halfS[i], this.halfWidth);
      samples[i].banking = bankS[i];
      samples[i].up.set(0, 1, 0).addScaledVector(samples[i].right, -bankS[i] * 0.5).normalize();
    }
  }

  /**
   * Rotate the sample array so s = 0 sits START_BEFORE metres in front of
   * START_CORNER. Authored rather than detected, so the grid, the pit lane and
   * the first braking zone all land where the layout intends.
   */
  _rotateStart(corners) {
    const s = this.samples;
    const n = s.length;
    let first = -1;
    for (let i = 0; i < n; i++) if (s[i].corner === START_CORNER) { first = i; break; }
    if (first < 0) return;
    const offset = ((first - Math.round(START_BEFORE / this.step)) % n + n) % n;
    if (offset === 0) return;
    const rotated = s.slice(offset).concat(s.slice(0, offset));
    for (let i = 0; i < n; i++) rotated[i].s = i * this.step;
    this.samples = rotated;
    this.startIndexOffset = offset;
    void corners;
  }

  /** Named corner table: arc-length extents, apex, radius and turn direction. */
  _buildCornerTable(corners) {
    const s = this.samples;
    const n = s.length;
    this.corners = [];
    for (let c = 0; c < LAYOUT.length; c++) {
      // Find the (possibly wrapped) run of samples owned by this corner.
      let start = -1;
      for (let i = 0; i < n; i++) {
        const prev = s[(i - 1 + n) % n].corner;
        if (s[i].corner === c && prev !== c) { start = i; break; }
      }
      if (start < 0) continue;
      let len = 0;
      while (len < n && s[(start + len) % n].corner === c) len++;

      let peak = start, peakK = 0;
      for (let d = 0; d < len; d++) {
        const k = Math.abs(s[(start + d) % n].curvature);
        if (k > peakK) { peakK = k; peak = start + d; }
      }
      const spec = LAYOUT[c];
      const geom = corners[c];
      this.corners.push({
        index: this.corners.length,
        layoutIndex: c,
        name: spec.name,
        number: this.corners.length + 1,
        sIn: this.wrapS(start * this.step),
        sOut: this.wrapS((start + len) * this.step),
        sApex: this.wrapS((start + len * 0.58) * this.step),
        length: len * this.step,
        radius: geom.radius,
        side: geom.side,                  // +1 = right-hander
        peakCurvature: peakK,
        bank: spec.bank ?? 0,
        width: spec.width ?? TRACK_WIDTH,
        kerb: spec.kerb ?? 'standard',
        sausage: !!spec.sausage,
        negative: !!spec.negative,
      });
    }
    this.corners.sort((a, b) => a.sIn - b.sIn);
    this.corners.forEach((c, i) => { c.index = i; c.number = i + 1; });
  }

  _buildSpatialIndex() {
    this._cell = 40;
    this._grid.clear();
    for (let i = 0; i < this.samples.length; i++) {
      const p = this.samples[i].position;
      const key = `${Math.floor(p.x / this._cell)},${Math.floor(p.z / this._cell)}`;
      let arr = this._grid.get(key);
      if (!arr) this._grid.set(key, (arr = []));
      arr.push(i);
    }
  }

  /**
   * Minimum-curvature racing line under the track-width constraint.
   *
   * Writing the line as `centre(s) + right(s) * o(s)`, the world-space
   * curvature of the line is (to second order) `k(s) + o''(s)`. Relaxing
   * `o` toward `-k * step^2 / 2` while clamping to the usable width therefore
   * straightens the path — which is exactly the out-in-out a driver takes.
   */
  _computeRacingLine() {
    const n = this.samples.length;
    const h2 = (this.step * this.step) / 2;
    const limit = new Float32Array(n);
    for (let i = 0; i < n; i++) limit[i] = Math.max(1.0, this.samples[i].width - 1.15);

    let off = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const k = this.samples[i].curvature;
      off[i] = clamp(Math.sign(k) * Math.abs(k) * 900, -limit[i], limit[i]);
    }
    const next = new Float32Array(n);
    for (let pass = 0; pass < 2600; pass++) {
      for (let i = 0; i < n; i++) {
        const a = off[(i - 1 + n) % n], b = off[(i + 1) % n];
        const target = (a + b) * 0.5 + h2 * this.samples[i].curvature;
        next[i] = clamp(off[i] + 0.42 * (target - off[i]), -limit[i], limit[i]);
      }
      off.set(next);
    }
    // A driver sacrifices a little entry for exit: bias the line marginally
    // late by shifting it against the direction of travel.
    const shift = Math.round(6 / this.step);
    const biased = new Float32Array(n);
    for (let i = 0; i < n; i++) biased[i] = off[(i - shift + n) % n] * 0.35 + off[i] * 0.65;
    off = smoothLoop(biased, 2, 1);

    for (let i = 0; i < n; i++) this.samples[i].racing = clamp(off[i], -limit[i], limit[i]);
  }

  /**
   * Quasi-static speed profile along the racing line, used to place rubber
   * build-up in the braking zones and exported for the AI and the HUD.
   */
  _computeSpeedProfile() {
    const n = this.samples.length;
    const A_LAT = 29, A_BRAKE = 44, A_ACCEL = 11.5, V_MAX = 87;
    const step = this.step;

    // Curvature of the racing line, not of the centreline.
    const kLine = new Float32Array(n);
    const p = (i) => {
      const sm = this.samples[((i % n) + n) % n];
      return { x: sm.position.x + sm.right.x * sm.racing, z: sm.position.z + sm.right.z * sm.racing };
    };
    for (let i = 0; i < n; i++) {
      const a = p(i - 3), b = p(i), c = p(i + 3);
      const d1x = b.x - a.x, d1z = b.z - a.z, d2x = c.x - b.x, d2z = c.z - b.z;
      const cross = d1x * d2z - d1z * d2x;
      const l1 = Math.hypot(d1x, d1z), l2 = Math.hypot(d2x, d2z);
      kLine[i] = Math.abs(cross) / Math.max(1e-4, l1 * l2 * ((l1 + l2) * 0.5));
    }
    const kS = smoothLoop(kLine, Math.round(8 / step), 2);

    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) v[i] = Math.min(V_MAX, Math.sqrt(A_LAT / Math.max(1e-5, kS[i])));
    for (let pass = 0; pass < 3; pass++) {
      for (let i = n - 1; i >= 0; i--) {
        const j = (i + 1) % n;
        v[i] = Math.min(v[i], Math.sqrt(v[j] * v[j] + 2 * A_BRAKE * step));
      }
      for (let i = 0; i < n; i++) {
        const j = (i - 1 + n) % n;
        v[i] = Math.min(v[i], Math.sqrt(v[j] * v[j] + 2 * A_ACCEL * step));
      }
    }
    this.speedProfile = v;

    const brake = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const decel = (v[i] * v[i] - v[j] * v[j]) / (2 * step);
      brake[i] = clamp(decel / A_BRAKE, 0, 1);
    }
    this.brakeProfile = smoothLoop(brake, Math.round(6 / step), 2);
  }

  _findDrsZones() {
    const n = this.samples.length;
    const straight = (i) => Math.abs(this.samples[i % n].curvature) < 0.0026;
    const runs = [];
    let start = -1;
    for (let i = 0; i < n * 2; i++) {
      if (straight(i)) { if (start < 0) start = i; }
      else if (start >= 0) {
        if (i - start > 4) runs.push({ a: start % n, len: (i - start) * this.step });
        start = -1;
        if (i >= n) break;
      }
    }
    const seen = new Set();
    const unique = runs.filter((r) => (seen.has(r.a) ? false : (seen.add(r.a), true)));
    unique.sort((a, b) => b.len - a.len);
    const circDist = (a, bb) => { const d = Math.abs(this.wrapS(a - bb)); return Math.min(d, this.length - d); };
    for (const r of unique) {
      if (r.len < 260) continue;
      const sStart = this.wrapS(r.a * this.step + 70);
      const sEnd = this.wrapS(r.a * this.step + r.len - 55);
      if (this.drsZones.some((z) => circDist(z.startS, sStart) < 420 || circDist(z.endS, sEnd) < 420)) continue;
      this.drsZones.push({
        detectS: this.wrapS(sStart - 150),
        startS: sStart,
        endS: sEnd,
        length: r.len,
      });
      if (this.drsZones.length >= 3) break;
    }
    this.drsZones.sort((a, b) => a.startS - b.startS);
  }

  // -- shared surface maths -------------------------------------------------

  /**
   * Height of the racing surface at a lateral offset, relative to the
   * centreline. `environment.js` inlines this same expression — see the file
   * header before changing it.
   */
  _crossSlope(sample, lateral) {
    return -Math.abs(lateral / this.halfWidth) * CROWN + sample.banking * lateral * 0.5;
  }

  // -- meshes ---------------------------------------------------------------

  _trackMaterial() {
    return assets.material('track/asphalt', () => {
      const maps = assets.get('track/asphaltMaps', () => {
        // 2048, NOT 1024. `coarse: 2.1` asks for 300 chippings across the 4 m
        // tile = a 13 mm SMA surface course. At 1024 that chip is 3.3 texels —
        // below what a worley cell can resolve, so the aggregate mipped away to
        // a flat grey felt and there was no visible surface texture at all three
        // metres from the lens. At 2048 it is 6.6 texels and reads.
        const m = cloneMaps(asphalt({ size: 2048, wear: 0.24, coarse: 2.1, key: 'track/asphalt-race' }));
        setRepeat(m, 1, 1);
        return m;
      });
      const detail = assets.texture('track/detail', asphaltDetailTexture);

      const mat = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        roughness: 1,
        metalness: 0,
        envMapIntensity: 0.8,
        dithering: true,
      });
      mat.normalScale.set(0.9, 0.9);

      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uDetail = { value: detail };
        shader.uniforms.uDetailScale = { value: 1 / DETAIL_WORLD_SIZE };
        shader.uniforms.uTint = { value: new THREE.Color(1.07, 1.0, 0.93) };
        // Arc-length window of the resurfaced section, metres (see _buildRoad).
        shader.uniforms.uRepave = { value: new THREE.Vector2(this._repaveA ?? 0, this._repaveB ?? 0) };

        shader.vertexShader = shader.vertexShader
          .replace('void main() {', /* glsl */`
            attribute vec4 aWear;
            varying vec4 vWear;
            varying vec3 vWorld;
            void main() {
          `)
          .replace('#include <begin_vertex>', /* glsl */`
            #include <begin_vertex>
            vWear = aWear;
            vWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
          `);

        shader.fragmentShader = shader.fragmentShader
          .replace('void main() {', /* glsl */`
            uniform sampler2D uDetail;
            uniform float uDetailScale;
            uniform vec3 uTint;
            uniform vec2 uRepave;
            varying vec4 vWear;
            varying vec3 vWorld;
            vec3 apexNrmTexel = vec3( 0.5, 0.5, 1.0 );
            float apexRough = 1.0;

            vec2 apexRot( vec2 p, float c, float s ) { return vec2( p.x * c - p.y * s, p.x * s + p.y * c ); }
            float apexHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
            float apexNoise( vec2 p ) {
              vec2 i = floor( p ), f = fract( p );
              f = f * f * ( 3.0 - 2.0 * f );
              float a = apexHash( i ), b = apexHash( i + vec2( 1.0, 0.0 ) );
              float c = apexHash( i + vec2( 0.0, 1.0 ) ), d = apexHash( i + vec2( 1.0, 1.0 ) );
              return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
            }
            void main() {
          `)
          // Two rotated, differently scaled samples of the same asphalt tile,
          // cross-faded by world-space noise. Kills the 4 m periodicity that
          // otherwise reads as a chequerboard down a straight.
          .replace('#include <map_fragment>', /* glsl */`
            // AGGREGATE SCALE. uvB used to be uv * 0.3413, which stretches one
            // 4 m tile over 11.7 m and hands back 4 cm chippings — the single
            // reason the aggregate was countable from three metres. Scale the
            // second sample FINER than the first (never coarser) so the rotated
            // cross-fade still kills the 4 m periodicity without magnifying it.
            const float RC = 0.6743, RS = 0.7384;               // cos/sin(47.6 deg)
            vec2 uvA = vMapUv;
            vec2 uvB = apexRot( vMapUv, RC, RS ) * 1.3707 + vec2( 7.31, 2.17 );
            float blend = smoothstep( 0.34, 0.66, apexNoise( vWorld.xz * 0.0725 ) );

            // Road-frame metres. The ribbon is UV'd as (lateral/4, s/4) and the
            // maps are at repeat = 1, so this is exact.
            float latM = vMapUv.x * 4.0;
            float sM   = vMapUv.y * 4.0;
            float footLat = max( fwidth( latM ), 1e-5 );
            float footS   = max( fwidth( sM ),   1e-5 );

            vec4 sampledDiffuseColor = mix( texture2D( map, uvA ), texture2D( map, uvB ), blend );
            vec3 nA = texture2D( normalMap, uvA ).xyz;
            vec3 nB = texture2D( normalMap, uvB ).xyz;
            nB.xy = apexRot( nB.xy - 0.5, RC, -RS ) + 0.5;
            apexNrmTexel = mix( nA, nB, blend );
            vec2 ormRG = mix( texture2D( roughnessMap, uvA ).rg, texture2D( roughnessMap, uvB ).rg, blend );
            apexRough = ormRG.g;

            vec4 det = texture2D( uDetail, vWorld.xz * uDetailScale );
            vec4 det2 = texture2D( uDetail, vWorld.xz * uDetailScale * 0.379 + vec2( 0.37, 0.81 ) );

            // Macro tone: two octaves of very low frequency plus the mask's own
            // blue channel, so no two hundred metres of track look alike. Kept
            // deliberately shallow — at +-20 % this read as damp patches.
            float macro = apexNoise( vWorld.xz * 0.0132 ) * 0.55 + apexNoise( vWorld.xz * 0.0041 ) * 0.45;
            sampledDiffuseColor.rgb *= 0.88 + macro * 0.24;
            sampledDiffuseColor.rgb *= 0.94 + det.b * 0.13 + det2.b * 0.07;

            // Local repairs: lighter, coarser, slightly matter.
            float patchAmt = max( det.g, det2.g * 0.6 );
            sampledDiffuseColor.rgb *= mix( 1.0, 1.14, patchAmt );
            apexRough = mix( apexRough, 1.0, patchAmt * 0.30 );

            // ---- PAVING JOINTS ---------------------------------------------
            // A racing surface is laid in 3.75 m screed passes, so it carries
            // longitudinal cold joints exactly parallel to the direction of
            // travel, plus a transverse construction joint wherever the paving
            // train stopped. Both are analytic in road-frame metres, and both
            // use a coverage term (line width over pixel footprint) so a joint
            // fades out with distance instead of aliasing into a dashed line.
            float dLong = abs( fract( latM / 3.75 + 0.5 ) - 0.5 ) * 3.75;
            float covLong = clamp( ( 0.012 - dLong ) / footLat + 0.5, 0.0, 1.0 );

            float segT = floor( sM / 57.0 );
            float jitT = ( apexHash( vec2( segT, 17.0 ) ) - 0.5 ) * 22.0;
            float dTrans = abs( sM - ( segT * 57.0 + 28.5 + jitT ) );
            float covTrans = clamp( ( 0.016 - dTrans ) / footS + 0.5, 0.0, 1.0 );

            // ---- RESURFACED SECTION ----------------------------------------
            // One stretch of the lap was relaid: a different asphalt age, darker
            // and finer than the oxidised majority, with a hard transverse joint
            // at each end. uRepave is (sStart, sEnd) in metres.
            float inRep = step( uRepave.x, sM ) * step( sM, uRepave.y );
            float dRep = min( abs( sM - uRepave.x ), abs( sM - uRepave.y ) );
            float covRep = clamp( ( 0.026 - dRep ) / footS + 0.5, 0.0, 1.0 );
            sampledDiffuseColor.rgb *= mix( 1.0, 0.90, inRep );
            apexRough = mix( apexRough, apexRough - 0.05, inRep );

            float joint = max( max( covLong, covTrans * 0.92 ), covRep );
            sampledDiffuseColor.rgb *= mix( 1.0, 0.56, joint );
            apexRough = mix( apexRough, 0.80, joint * 0.7 );

            // ---- EDGE LINE, ANALYTIC LOD -----------------------------------
            // The painted edge line is real geometry (0.14 m wide, see
            // _buildLines) and at 200 m that quad is a third of a pixel across:
            // it rasterises into a DASHED line, which reads as a lane divider
            // rather than a track limit. Same coverage term as the paving joints,
            // drawn UNDER the geometry — the mesh carries a negative polygon
            // offset and wins wherever it is actually resolved — so the line
            // hands over to a correctly anti-aliased grey instead of breaking up.
            float dEdge = abs( vWear.w + 0.16 );
            float covEdge = clamp( ( 0.07 - dEdge ) / footLat + 0.5, 0.0, 1.0 );
            sampledDiffuseColor.rgb = mix( sampledDiffuseColor.rgb, vec3( 0.52, 0.515, 0.495 ), covEdge );
            apexRough = mix( apexRough, 0.78, covEdge );

            // Tar snakes: near-black sealant, glossier than the aggregate — but
            // 0.42 is a near-mirror. On a horizontal plane seen at the grazing
            // angles a track spends its screen area at, a 0.42 lobe hands the
            // sealant the whole sky and each snake blows out to a bright white
            // ribbon on dark tarmac. Sealant is smooth ASPHALT, not glass.
            float tar = clamp( det.r * 1.15, 0.0, 1.0 );
            sampledDiffuseColor.rgb = mix( sampledDiffuseColor.rgb, vec3( 0.034, 0.032, 0.033 ), tar * 0.72 );
            apexRough = mix( apexRough, 0.72, tar * 0.8 );
            apexNrmTexel.xy = mix( apexNrmTexel.xy, vec2( 0.5 ), tar * 0.7 );

            // Laid-in rubber fills the voids: darker, smoother, glossier. Same
            // ceiling argument as the tar above — the racing line is a sheen, not
            // a reflection.
            float rub = vWear.x;
            apexRough = mix( apexRough, 0.66, rub * 0.85 );
            apexNrmTexel.xy = mix( apexNrmTexel.xy, vec2( 0.5 ), rub * 0.55 );
            // Marbles and dust off-line go the other way. This is where the
            // on-line/off-line contrast now lives, since the albedo term that used
            // to carry it read as paint.
            apexRough = mix( apexRough, 1.0, vWear.y * 0.80 );

            // SPECULAR ANTI-ALIASING, DRY. weather.js does this in the wet
            // branch and documents why; the dry surface needs it for the same
            // reason. The bands above are metre-scale, and a long-lens broadcast
            // camera views the road at 10-15 deg, which stretches one pixel's
            // world footprint across the road by ~1/sin(depression). A smooth band
            // integrated over that footprint hands back a single sky sample and
            // reads as a painted line. Widening the lobe with the footprint keeps
            // the sheen where it is resolved and folds it back into the aggregate
            // where it is not.
            vec2 apexFoot = fwidth( vWorld.xz );
            apexRough = clamp( apexRough + clamp( length( apexFoot ) * 1.6, 0.0, 0.32 ), 0.0, 1.0 );

            sampledDiffuseColor.rgb *= uTint;
            diffuseColor *= sampledDiffuseColor;
          `)
          .replace('#include <roughnessmap_fragment>', /* glsl */`
            float roughnessFactor = roughness * apexRough;
          `)
          .replace('#include <normal_fragment_maps>', /* glsl */`
            vec3 mapN = apexNrmTexel * 2.0 - 1.0;
            mapN.xy *= normalScale;
            normal = normalize( tbn * mapN );
          `);
      };
      mat.customProgramCacheKey = () => 'apex-track-asphalt';
      return mat;
    });
  }

  _buildRoad() {
    const n = this.samples.length;
    const hw = this.halfWidth;
    const brake = this.brakeProfile;
    const L = this.length;

    // The relaid section: 15 % of the lap, a different asphalt age. Read by the
    // shader as a uniform in metres of arc length; must not straddle s = 0.
    this._repaveA = L * 0.40;
    this._repaveB = L * 0.55;

    // 33 columns across the paved envelope, a verge column each side, and an
    // OVERHANG column 0.5 m further out sloping 4.5 cm down.
    //
    // The overhang exists to kill the 1-2 px olive line that ran along the whole
    // outboard track edge: the environment's run-off apron picks the surface up
    // at exactly hw + VERGE, and any sub-pixel disagreement between the two
    // ribbons there let the green verge behind them show through on the
    // highest-contrast edge in the frame. Tucking my own asphalt under theirs
    // means the worst case is asphalt-on-asphalt, never grass.
    const INNER = 33;
    const cols = new Float32Array(INNER + 4);
    cols[0] = -(hw + VERGE + 0.5);
    cols[1] = -(hw + VERGE);
    for (let c = 0; c < INNER; c++) cols[c + 2] = (-1 + (2 * c) / (INNER - 1)) * hw;
    cols[INNER + 2] = hw + VERGE;
    cols[INNER + 3] = hw + VERGE + 0.5;
    const cc = cols.length;
    const rows = n + 1;

    const pos = new Float32Array(rows * cc * 3);
    const uv = new Float32Array(rows * cc * 2);
    const col = new Float32Array(rows * cc * 3);
    const wear = new Float32Array(rows * cc * 4);
    const idx = [];

    let pi = 0, ui = 0, ci = 0, wi = 0;
    const tmp = new THREE.Vector3();
    for (let r = 0; r < rows; r++) {
      const sm = this.samples[r % n];
      const s = r * this.step;
      const w = sm.width;
      const bk = brake[r % n];

      // Signed arc-length distance from the start/finish line, so the launch
      // rubber the whole grid lays down every start can be placed on it.
      const ds = s > L * 0.5 ? s - L : s;
      const launch = smoothstep(-182, -140, ds) * smoothstep(78, 34, ds);

      for (let c = 0; c < cc; c++) {
        const lat = cols[c];
        const al = Math.abs(lat);
        tmp.copy(sm.position).addScaledVector(sm.right, lat);
        // The verge matches the run-off apron's own drop profile so there is no
        // step where environment.js picks the surface up; the overhang column
        // continues past it, deliberately lower so it always loses the depth
        // test to whatever the environment lays on top.
        const droop = clamp(VERGE / 22, 0, 1) * 0.85 * clamp((al - hw) / VERGE, 0, 1)
          + (al > hw + VERGE ? 0.045 : 0);
        tmp.y += this._crossSlope(sm, lat) - droop;
        pos[pi++] = tmp.x; pos[pi++] = tmp.y; pos[pi++] = tmp.z;
        uv[ui++] = lat / 4; uv[ui++] = s / 4;

        const dRacing = Math.abs(lat - sm.racing);
        // Rubber: a tight glossy core on the line, widening into a fan under
        // braking where twenty cars lock up in the same forty metres.
        // 2.4 m half-width, not 3.3: a 6.6 m band is wider than the racing
        // surface either side of the line, so it washed the whole road instead
        // of reading as a laid-in strip you could point at.
        const core = smoothstep(2.4, 0.5, dRacing);
        const fan = smoothstep(5.2, 1.2, dRacing) * bk;
        const onSurface = smoothstep(w + 0.7, w - 0.6, al);
        const rub = clamp(core * 0.82 + fan * 0.85 + launch * 0.55, 0, 1) * onSurface;
        // Marbles: shed rubber sweeps to the outside of the racing surface —
        // but it stops AT the white line. Letting it run on into the verge is
        // what put a bright band along the outboard edge.
        const dust = clamp(
          smoothstep(w * 0.55, w * 0.98, al) * smoothstep(w + 0.10, w - 0.30, al) * (1 - core * 0.9),
          0, 1);
        // 0 on the racing surface, 1 out on the verge.
        const shoulder = smoothstep(w - 0.05, w + 0.85, al);

        // TRACK-WEAR CONTRAST IS A NARROW BAND, NOT A PAINT JOB.
        //
        // `dust` and `shoulder` are both functions of |lat| while `core` follows
        // the racing line, so their product is a pair of longitudinal bands whose
        // inner edge snakes across the road wherever the line does. At the old
        // gains (1.24 x 1.18 x 1.10 = 1.6x brighter than the racing surface) those
        // bands stopped reading as a dusty, marbled outside line and started
        // reading as WHITE PAINTED SQUIGGLES drawn over the corner — the single
        // most artificial thing in the chase, cockpit, tv and front frames.
        //
        // A photograph of an off-line strip is maybe 8-12% lighter than the
        // rubbered-in line and a lot DULLER; the contrast belongs in roughness
        // (see `vWear.y` in the shader), not in albedo. Keep the sign of every
        // term, cut the gains to what a camera actually records.
        //
        // The verge outside the white line is DIRTY asphalt — dust, marbles and
        // grass clippings, a couple of stops down and desaturated. It used to be
        // brightened 13 % and tinted warm, and because it is a single vertex
        // column that ramp peaked exactly on the outer edge: a 1-2 px olive line
        // down the whole side of the frame.
        let shade = 1.0;
        shade *= lerp(1, 0.58, rub);
        shade *= lerp(1, 1.10, dust);
        shade *= lerp(1, 0.90, shoulder);
        col[ci++] = clamp(shade * (1 + dust * 0.035), 0, 2);
        col[ci++] = clamp(shade * (1 + dust * 0.008 + shoulder * 0.010), 0, 2);
        col[ci++] = clamp(shade * (1 - dust * 0.045) * (1 + rub * 0.04), 0, 2);
        // .w = signed metres outboard of the track limit, so the fragment
        // shader can draw the edge line analytically when the real painted quad
        // has shrunk below a pixel (see the road shader's EDGE LINE block).
        wear[wi++] = rub; wear[wi++] = dust; wear[wi++] = shoulder; wear[wi++] = al - w;
      }
    }
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cc - 1; c++) {
        const a = r * cc + c, b = a + 1, d = a + cc, e = d + 1;
        // Columns run along +right, rows along +tangent, right x tangent = +up,
        // so this is the winding that makes the road face the sky.
        idx.push(a, b, d, b, e, d);
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aWear', new THREE.BufferAttribute(wear, 4));
    g.setIndex(idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();

    const mesh = new THREE.Mesh(g, this._trackMaterial());
    mesh.name = 'TrackSurface';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    return mesh;
  }

  // -- kerbs ----------------------------------------------------------------

  /**
   * Painted kerbs, sausage kerbs, negative kerbs and astroturf, one merged mesh
   * each. Kerbs exist only where a corner asks for one, and always sit on the
   * racing surface's own edge (which varies with `sample.width`).
   *
   * A KERB IS PRECAST UNITS, NOT A PAINTED RIBBON. This used to be one smooth
   * ribbon with a red/white texture, and it read as exactly that: a flat painted
   * strip with 5 px soft stripe edges, because a mip-filtered colour band cannot
   * be sharp and a smooth ribbon has no shadow line anywhere on it. It is now
   * ~0.9 m concrete units laid end to end with a real recessed joint between
   * them, the red and white carried by VERTEX COLOUR (infinitely sharp at any
   * distance, any mip level) and a per-unit settle so no two units sit exactly
   * flush. The 91 mm serrations stay in the normal map — geometry at that pitch
   * would cost 600 k triangles and be sub-pixel past 30 m.
   *
   * EXTENTS. Real circuits kerb the apex and the first 30-60 m of exit and leave
   * everything else as a white line on tarmac. Laying an apex kerb across a full
   * 300 m fillet plus a 190 m exit kerb, as this did, put an unbroken candy
   * stripe down both sides of every wide shot and made it the dominant graphic
   * element in the frame. The apex kerb is now a <=115 m window around the apex,
   * the exit kerb is clamp(len*0.3 + 25, 25, 70), entry kerbs are chicane- and
   * hairpin-only, and corners above a 300 m radius get no kerb at all.
   */
  _buildKerbs() {
    const group = new THREE.Group();
    group.name = 'Kerbs';
    const n = this.samples.length;
    const hw = this.halfWidth;
    const rng = makeRng(hashSeed('track/kerb-units'));

    const painted = { pos: [], uv: [], col: [], idx: [], base: 0 };
    const sausage = { pos: [], uv: [], col: [], idx: [], base: 0 };
    const negative = { pos: [], uv: [], col: [], idx: [], base: 0 };
    const astro = { pos: [], uv: [], col: [], idx: [], base: 0 };
    const tmp = new THREE.Vector3();
    const scratch = {
      position: new THREE.Vector3(), tangent: new THREE.Vector3(),
      right: new THREE.Vector3(), up: new THREE.Vector3(),
    };

    // Drop of the road ribbon below the crown baseline at |lat|. MUST match
    // _buildRoad's `droop` or the kerb's outer flange floats above the asphalt
    // and you can see under it at grazing angles.
    const droopAt = (al) => clamp(VERGE / 22, 0, 1) * 0.85 * clamp((al - hw) / VERGE, 0, 1);

    /**
     * Extrude `profile` (lateral offset from the track edge, height above it)
     * along the arc from sA to sB on `side`. `tint` shades the paint where the
     * cars actually run over it.
     */
    const ribbon = (buf, sA, sB, side, profile, tileMetres, tintFn) => {
      const iA = Math.round(this.wrapS(sA) / this.step);
      let span = Math.round((this.wrapS(sB) - this.wrapS(sA) + this.length) % this.length / this.step);
      if (span < 5) return;
      span = Math.min(span, n - 2);
      const pc = profile.length;
      const fadeRows = Math.min(9, Math.floor(span / 3));

      for (let r = 0; r <= span; r++) {
        const sm = this.samples[(iA + r) % n];
        const dist = (iA + r) * this.step;
        const fade = clamp(Math.min(r, span - r) / Math.max(1, fadeRows), 0, 1);
        const smoothFade = fade * fade * (3 - 2 * fade);
        const t = tintFn ? tintFn(r / span) : 1;
        for (let c = 0; c < pc; c++) {
          const p = profile[c];
          const lat = side * (sm.width + p.lat);
          tmp.copy(sm.position).addScaledVector(sm.right, lat);
          tmp.y += this._crossSlope(sm, lat) + p.h * smoothFade;
          buf.pos.push(tmp.x, tmp.y, tmp.z);
          buf.uv.push(dist / tileMetres, p.v);
          buf.col.push(t, t, t);
        }
      }
      for (let r = 0; r < span; r++) {
        for (let c = 0; c < pc - 1; c++) {
          const i0 = buf.base + r * pc + c;
          const i1 = i0 + 1, i2 = i0 + pc, i3 = i2 + 1;
          if (side > 0) buf.idx.push(i0, i1, i2, i1, i3, i2);
          else buf.idx.push(i0, i2, i1, i1, i2, i3);
        }
      }
      buf.base += (span + 1) * pc;
    };

    // One precast unit's cross-section. `tint` darkens the faces that are not
    // painted (the outer face and the flange), `skirt` means "follow the road
    // surface at this lateral offset, this far below it".
    //
    // The inner edge runs 10 cm UNDER the road ribbon at +4 mm with the material
    // on a negative polygonOffset, so the asphalt/kerb junction cannot open a
    // sliver: the previous profile ended 30 cm outboard at h = -75 mm, which dips
    // below the asphalt plane, and the green verge behind it showed through the
    // undercut as a lime line along the highest-contrast edge in the frame.
    // SIX columns, not eight. Every column is a longitudinal strip, and the
    // ribbon now emits ~30 rows per metre, so each extra column costs ~60 quads
    // per metre of kerb. Measured on `chase` at 1080p, the two columns removed
    // here (a 35 mm arris and a doubled skirt) were worth 1.2 ms/frame and are
    // sub-pixel past 8 m.
    const kerbProfile = (width, height) => ([
      { lat: -0.04, h: 0.004, v: 0.00, tint: 0.85 },
      { lat: 0.05, h: height * 0.45, v: 0.07, tint: 1 },
      { lat: 0.22, h: height * 0.93, v: 0.19, tint: 1 },
      { lat: width * 0.62, h: height, v: 0.56, tint: 1 },
      { lat: width, h: height * 0.55, v: 1.00, tint: 0.92 },
      { lat: width + 0.12, skirt: -0.008, v: 0.92, tint: 0.45 },
    ]);

    /**
     * Astroturf: the strip that terminates a kerb run at each end, so the kerb
     * stops instead of being cut off square. `taperAt` is which end runs out to
     * nothing (-1 = the sA end, +1 = the sB end).
     *
     * This is deliberately NOT a `ribbon`: a constant-width strip of flat green
     * abutting the tarmac reads as a painted rectangle three metres from the
     * lens, which is what the chase frame showed. It has to narrow to a point
     * away from the kerb, and it has to carry the grass tile at its real world
     * scale (u AND v in units of the 3 m `grass()` tile) or it magnifies into an
     * untextured slab.
     */
    const astroRun = (sA, sB, side, width, taperAt) => {
      const spanM = (this.wrapS(sB) - this.wrapS(sA) + this.length) % this.length;
      if (spanM < 2 || spanM > 60) return;
      const steps = Math.max(4, Math.round(spanM / 1.5));
      for (let r = 0; r <= steps; r++) {
        const t = r / steps;
        const d = spanM * t;
        const sm = this.sampleAt(this.wrapS(sA + d), scratch);
        // 1 at the kerb end, 0 at the open end.
        const k = taperAt > 0 ? 1 - t : t;
        const wr = width * (k * k * (3 - 2 * k)) * 0.98 + 0.02;
        for (const p of [
          { lat: -0.02, h: 0.006 },
          { lat: wr * 0.5, h: 0.010 },
          { lat: wr, h: 0.004 },
        ]) {
          const lat = side * (sm.width + p.lat);
          tmp.copy(sm.position).addScaledVector(sm.right, lat);
          tmp.y += this._crossSlope(sm, lat) + p.h;
          astro.pos.push(tmp.x, tmp.y, tmp.z);
          astro.uv.push((sA + d) / 3, (0.02 + p.lat) / 3);
          astro.col.push(1, 1, 1);
        }
      }
      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < 2; c++) {
          const i0 = astro.base + r * 3 + c;
          const i1 = i0 + 1, i2 = i0 + 3, i3 = i2 + 1;
          if (side > 0) astro.idx.push(i0, i1, i2, i1, i3, i2);
          else astro.idx.push(i0, i2, i1, i1, i2, i3);
        }
      }
      astro.base += (steps + 1) * 3;
    };

    // SERRATIONS ARE GEOMETRY, NOT A NORMAL MAP.
    //
    // A normal map cannot self-shadow and cannot break a silhouette, so a
    // normal-mapped serration on a 5 cm kerb disappears the moment the sun is
    // anywhere but side-on: the kerb goes back to reading as a flat painted
    // ribbon, which is exactly what the review saw. A real FIA kerb is a line of
    // precast units whose top face is cut into transverse ribs at a ~125 mm
    // pitch with ~16 mm of relief, with a recessed expansion joint every unit.
    // Both are now rows in the extruded ribbon, so every rib throws a real
    // shadow, breaks the outer edge line, and stays hard at every mip level.
    //
    // EVERY LONGITUDINAL STRIP IS ITS OWN PAIR OF ROWS. This is the whole trick,
    // and getting it wrong is why the first cut of this still looked flat:
    // `computeVertexNormals` averages the faces meeting at a vertex, and on a
    // triangle wave the up-slope and down-slope either side of a crest average to
    // *straight up*. Share the rows and every normal on the kerb comes back
    // vertical — perfect geometry, perfectly flat shading. Duplicating the rows
    // costs vertices but no extra triangles, and it is the only way the facets
    // shade as facets.
    //
    // COST. ~30 rows/m x 8 columns over ~1.5 km of kerb is ~350 k vertices and
    // ~350 k triangles in ONE merged, static, non-shadow-casting mesh.
    const RIB = 0.18;                  // serration pitch, metres
    const RIBS_PER_UNIT = 5;
    const UNIT = RIB * RIBS_PER_UNIT;  // 0.90 m precast unit
    const JOINT = 0.026;               // expansion joint between two units
    const PITCH = UNIT + JOINT;
    const GROOVE = 0.017;              // serration depth, metres
    const JOINT_DROP = 0.024;          // expansion-joint recess, metres
    const TAPER = 4.0;                 // metres over which a run grows/dies
    // How much of the groove each profile column sees. The inner lip (under the
    // road) and the outer skirt (under the run-off) must stay put or the kerb
    // opens a sliver against its neighbours; only the top face is cut.
    const TOP = [0, 0.35, 0.90, 1, 0.65, 0];
    // Albedo of PAINTED CONCRETE IN SUNLIGHT, not of paper. At the old values
    // (0.89 white over a 0.90 texture base) every kerb pixel in `chase` measured
    // 249-251 in the red channel — clipped, so all the relief shading was thrown
    // away before it reached the tonemap and the kerb read as flat plastic.
    const RED = [0.44, 0.074, 0.072];
    const WHITE = [0.70, 0.688, 0.665];
    const MORTAR = [0.26, 0.254, 0.250];

    /**
     * Lay a kerb as discrete precast units from sA to sB on `side`.
     * Rows land on rib crests, rib troughs and joint recesses, so every colour
     * change, every serration and every joint is a hard geometric edge.
     */
    const kerbRun = (sA, sB, side, wantW, wantH) => {
      const spanM = (this.wrapS(sB) - this.wrapS(sA) + this.length) % this.length;
      // A reversed pair of arc positions wraps into a span of nearly a whole
      // lap, which lays the kerb over itself three times over and turns every
      // hard paint edge into z-fighting mush. Nothing on this circuit wants more
      // than ~70 m of kerb in one run.
      if (spanM < PITCH * 3 || spanM > 120) return;
      const units = Math.max(3, Math.round(spanM / PITCH));
      const total = units * PITCH;

      // (distance along the run, height multiplier, groove depth, colour) per row.
      const rows = [];
      for (let k = 0; k < units; k++) {
        const d0 = k * PITCH;
        const col = (k & 1) === 0 ? RED : WHITE;
        // Settle: a real kerb line is laid by hand and no two units are flush.
        const settle = 1 + (rng() - 0.5) * 0.10;
        for (let j = 0; j < RIBS_PER_UNIT; j++) {
          // Crest, then trough. Grooves collect rubber dust, so they are darker
          // than the crest even in flat light — that is the hard line that makes
          // the ribs countable at 40 m where the shading has gone sub-pixel.
          rows.push({ d: d0 + j * RIB, drop: 0, m: settle, col, shade: 1 });
          rows.push({ d: d0 + (j + 0.5) * RIB, drop: GROOVE, m: settle, col, shade: 0.74 });
        }
        rows.push({ d: d0 + UNIT, drop: 0, m: settle, col, shade: 1 });
        rows.push({ d: d0 + UNIT + 0.005, drop: JOINT_DROP, m: settle, col: MORTAR, shade: 0.9 });
        rows.push({ d: d0 + PITCH - 0.005, drop: JOINT_DROP, m: settle, col: MORTAR, shade: 0.9 });
      }
      rows.push({ d: total, drop: 0, m: 1, col: (units & 1) === 0 ? RED : WHITE, shade: 1 });

      const pc = 6;
      const emitRow = (row) => {
        const sm = this.sampleAt(this.wrapS(sA + row.d), scratch);
        const taper = smoothstep(0, TAPER, row.d) * smoothstep(0, TAPER, total - row.d);
        // Never let the kerb reach past the paved envelope: everything outboard
        // of hw + VERGE belongs to environment.js and is usually green.
        const room = hw + VERGE - 0.14 - sm.width;
        const w = clamp(wantW, 0.50, Math.max(0.50, room)) * lerp(0.42, 1, taper);
        const h = wantH * row.m * taper;
        const profile = kerbProfile(w, h);
        for (let c = 0; c < pc; c++) {
          const p = profile[c];
          const lat = side * (sm.width + p.lat);
          const al = Math.abs(lat);
          tmp.copy(sm.position).addScaledVector(sm.right, lat);
          tmp.y += this._crossSlope(sm, lat)
            + (p.skirt !== undefined ? p.skirt - droopAt(al) : p.h - row.drop * TOP[c] * taper);
          painted.pos.push(tmp.x, tmp.y, tmp.z);
          painted.uv.push((sA + row.d) / KERB_TILE, p.v);
          const t = p.tint * row.shade;
          painted.col.push(row.col[0] * t, row.col[1] * t, row.col[2] * t);
        }
      };
      for (let r = 0; r < rows.length - 1; r++) {
        emitRow(rows[r]); emitRow(rows[r + 1]);
        const b0 = painted.base + r * 2 * pc;
        for (let c = 0; c < pc - 1; c++) {
          const i0 = b0 + c, i1 = i0 + 1, i2 = i0 + pc, i3 = i2 + 1;
          if (side > 0) painted.idx.push(i0, i1, i2, i1, i3, i2);
          else painted.idx.push(i0, i2, i1, i1, i2, i3);
        }
      }
      painted.base += (rows.length - 1) * 2 * pc;
    };

    // Negative kerb: the drainage gutter fast corners get instead of a ramp.
    const negProfile = [
      { lat: -0.02, h: 0.002, v: 0.0 },
      { lat: 0.22, h: -0.055, v: 0.2 },
      { lat: 0.75, h: -0.105, v: 0.5 },
      { lat: 1.25, h: -0.055, v: 0.8 },
      { lat: 1.55, h: 0.010, v: 1.0 },
      { lat: 1.90, h: -0.055, v: 0.9 },
    ];

    /** One sausage hump: a 4.2 m ramped block outboard of the exit kerb. */
    const humpRun = (sA, len, side, latIn, height) => {
      const ROWS = 11;
      const prof = [
        { lat: latIn, dh: 0.02, v: 0.00 },
        { lat: latIn + 0.22, dh: 0.92, v: 0.24 },
        { lat: latIn + 0.90, dh: 1.00, v: 0.72 },
        { lat: latIn + 1.14, dh: 0.10, v: 1.00 },
      ];
      const pc = prof.length;
      for (let r = 0; r < ROWS; r++) {
        const t = r / (ROWS - 1);
        const sm = this.sampleAt(this.wrapS(sA + len * t), scratch);
        const rise = smoothstep(0, 0.16, t) * smoothstep(1, 0.84, t);
        for (const p of prof) {
          const lat = side * (sm.width + p.lat);
          tmp.copy(sm.position).addScaledVector(sm.right, lat);
          tmp.y += this._crossSlope(sm, lat) + 0.004 + height * p.dh * rise;
          sausage.pos.push(tmp.x, tmp.y, tmp.z);
          sausage.uv.push(t * 0.5, p.v);
          sausage.col.push(1, 1, 1);
        }
      }
      for (let r = 0; r < ROWS - 1; r++) {
        for (let c = 0; c < pc - 1; c++) {
          const i0 = sausage.base + r * pc + c;
          const i1 = i0 + 1, i2 = i0 + pc, i3 = i2 + 1;
          if (side > 0) sausage.idx.push(i0, i1, i2, i1, i3, i2);
          else sausage.idx.push(i0, i2, i1, i1, i2, i3);
        }
      }
      sausage.base += ROWS * pc;
    };

    for (const corner of this.corners) {
      if (corner.kerb === 'none') continue;
      const inside = corner.side;                     // +1 right-hander
      const slow = corner.radius < 90;
      const chicane = corner.radius < 55;             // hairpins and chicanes
      // A fast curve is taken flat and nobody puts a wheel on the inside of it:
      // a white line is the whole story there.
      if (corner.radius >= 300 && !corner.negative) continue;
      // 190 m-plus: apex kerb only, no exit kerb. This is what breaks the
      // unbroken candy stripe — the review measured a red/white ribbon running
      // 300 m down BOTH sides of the `wide` frame, because a 218 m fillet was
      // getting a 115 m apex kerb inboard and a 70 m exit kerb outboard, which
      // then joined onto the next corner's.
      const fast = corner.radius >= 190;
      const kw = slow ? 1.18 : 0.98;
      const kh = slow ? 0.068 : 0.052;

      // Apex kerb, a window centred on the apex. Real apex kerbs are 40-60 m
      // however long the corner is; this used to run to 115 m.
      const toIn = Math.min(this.wrapS(corner.sApex - corner.sIn), 200);
      const toOut = Math.min(this.wrapS(corner.sOut - corner.sApex), 200);
      const inA = this.wrapS(corner.sApex - Math.min(toIn + 4, 34));
      const inB = this.wrapS(corner.sApex + Math.min(toOut + 8, 40));
      if (corner.negative) {
        // Gutter through the corner, a short run of raised kerb either side of
        // it. Do NOT express these as (apexWindow -> gutterStart): on a long
        // fillet the apex window opens well after turn-in and the pair reverses.
        const gA = this.wrapS(corner.sIn - 10), gB = this.wrapS(corner.sOut + 16);
        ribbon(negative, gA, gB, inside, negProfile, 3, null);
        kerbRun(this.wrapS(gA - 24), gA, inside, kw, kh);
        kerbRun(gB, this.wrapS(gB + 24), inside, kw, kh);
      } else {
        kerbRun(inA, inB, inside, kw, kh);
        // Astroturf where the kerb stops, inboard side.
        astroRun(this.wrapS(inA - 9), inA, inside, kw * 0.85, +1);
        astroRun(inB, this.wrapS(inB + 9), inside, kw * 0.85, -1);
      }

      // Exit kerb on the outside — where the car is actually unloaded. A fast
      // corner gets a token one; a slow one gets the full 40 m.
      {
        const exitLen = fast ? 22 : clamp(corner.length * 0.22 + 14, 14, 42);
        const exA = this.wrapS(corner.sApex + 6);
        const exB = this.wrapS(corner.sApex + 6 + exitLen);
        kerbRun(exA, exB, -inside, kw * 0.92, kh * 0.85);
        astroRun(exB, this.wrapS(exB + 9), -inside, kw * 0.78, -1);
      }

      // Entry kerb on the outside of a chicane or a hairpin, which is the only
      // place a driver actually clips the outside kerb turning in.
      if (chicane) {
        kerbRun(this.wrapS(corner.sIn - 20), this.wrapS(corner.sIn + 4), -inside, 0.92, 0.050);
      }

      // Sausage kerbs: discrete humps just beyond the exit kerb.
      //
      // These have to be built off INTERPOLATED samples. A hump is 4.2 m long
      // and the sample step is 2 m, so routing them through `ribbon` (which
      // steps whole samples and bails under five of them) emitted precisely
      // nothing — there has never been a sausage kerb on this circuit.
      if (corner.sausage) {
        const base = clamp(kw * 0.92, 0.5, hw + VERGE - 1.4 - this.sampleAt(corner.sApex).width);
        for (let hI = 0; hI < 4; hI++) {
          humpRun(this.wrapS(corner.sApex + 18 + hI * 6.4), 4.2, -inside, base, 0.155);
        }
      }
    }

    const finish = (buf, mat, name, cast = true) => {
      if (!buf.idx.length) return null;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uv, 2));
      g.setAttribute('color', new THREE.Float32BufferAttribute(buf.col, 3));
      g.setIndex(buf.idx);
      g.computeVertexNormals();
      g.computeBoundingSphere();
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = name;
      mesh.castShadow = cast;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      return mesh;
    };

    const kerbMat = assets.material('track/kerb', () => {
      const maps = assets.get('track/kerbMaps', () => {
        // NEUTRAL, not banded: the red/white is vertex colour on the unit
        // geometry, so it stays a hard edge at every distance and mip level.
        // `ribs: 0` — the serrations are real rows in the ribbon now, and a
        // normal-mapped rib at a different pitch on top of them beats against
        // the geometry into a moire.
        const m = cloneMaps(kerbStripe({
          size: 512, blocks: 6, ribs: 0, bands: false, ribCycles: 44,
          key: 'track/kerb-f1',
        }));
        setRepeat(m, 1, 1);
        return m;
      });
      const mat = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        roughness: 1, metalness: 0,
        envMapIntensity: 0.85,
        dithering: true,
        // The kerb's inner edge deliberately overlaps the road ribbon by 10 cm.
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
      });
      // The bake is now physically scaled (see kerbStripe), so this is 1:1.
      mat.normalScale.set(1, 1);
      return mat;
    });

    const astroMat = assets.material('track/astroturf', () => {
      const maps = assets.get('track/astroMaps', () => {
        const m = cloneMaps(grass({ size: 512, dry: 0.02, key: 'track/astro' }));
        setRepeat(m, 1, 1);
        return m;
      });
      // Real kerb astroturf is a DULL, blue-shifted synthetic green — nothing
      // like mown grass, and a long way off the 0x4e7a3a it used to be, which
      // photographed as a flat emerald rectangle painted on the tarmac.
      const mat = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        color: 0x3c5a34,
        roughness: 1, metalness: 0, envMapIntensity: 0.40,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
      });
      mat.normalScale.set(1.1, 1.1);
      return mat;
    });

    const sausageMat = assets.material('track/sausage', () => {
      const maps = assets.get('track/sausageMaps', () => {
        const m = cloneMaps(kerbStripe({
          size: 256, blocks: 3, ribs: 0,
          a: [0.78, 0.55, 0.04], c: [0.10, 0.10, 0.10],
          key: 'track/kerb-sausage',
        }));
        setRepeat(m, 1, 1);
        return m;
      });
      const mat = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        roughness: 1, metalness: 0, envMapIntensity: 0.7,
      });
      mat.normalScale.set(0.4, 0.4);
      return mat;
    });

    const negMat = assets.material('track/negativekerb', () => {
      const maps = assets.get('track/negMaps', () => {
        const m = cloneMaps(concrete({ size: 512, stain: 0.6, key: 'track/neg-concrete' }));
        setRepeat(m, 1, 1);
        return m;
      });
      const mat = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        color: 0x9d9c98,
        roughness: 1, metalness: 0, envMapIntensity: 0.6,
      });
      mat.normalScale.set(0.7, 0.7);
      return mat;
    });

    // SHADOW BUDGET. A painted kerb is 5 cm tall and sits flush against the
    // road, so its own cast shadow is a 5 cm line nobody can see — but at ~3 rows
    // per metre it is the heaviest static mesh on the track, and it would be
    // re-rasterised into all four cascades every frame. Its relief is lit
    // correctly from the geometry normals either way. Sausages are 15 cm and do
    // throw a real shadow, so they keep it.
    for (const m of [
      finish(painted, kerbMat, 'KerbsPainted', false),
      finish(sausage, sausageMat, 'KerbsSausage', true),
      finish(negative, negMat, 'KerbsNegative', false),
      finish(astro, astroMat, 'KerbsAstroturf', false),
    ]) if (m) group.add(m);

    return group;
  }

  // -- painted lines --------------------------------------------------------

  /**
   * Every flat painted marking except the grid: both edge lines, the pit entry
   * taper and the blue pit-exit line, merged into one mesh.
   */
  _buildLines() {
    const n = this.samples.length;
    const buf = { pos: [], uv: [], col: [], idx: [], base: 0 };
    const tmp = new THREE.Vector3();

    /**
     * A painted stripe of `width` metres whose centre follows `latAt(s)`.
     * `rgb` may be a function (t, sm, lat) -> [r,g,b] so brightness can be
     * modulated along the lap.
     */
    const stripe = (sA, sB, latAt, width, rgb, everySample = 1) => {
      const iA = Math.round(this.wrapS(sA) / this.step);
      const span = Math.max(2, Math.round(((this.wrapS(sB) - this.wrapS(sA) + this.length) % this.length) / this.step));
      const rowsUsed = [];
      for (let r = 0; r <= span; r += everySample) rowsUsed.push(r);
      if (rowsUsed[rowsUsed.length - 1] !== span) rowsUsed.push(span);

      for (const r of rowsUsed) {
        const sm = this.samples[(iA + r) % n];
        const s = (iA + r) * this.step;
        const centre = latAt(r / span, sm);
        const ink = typeof rgb === 'function' ? rgb(r / span, sm, centre) : rgb;
        for (const side of [-0.5, 0.5]) {
          const lat = centre + side * width;
          tmp.copy(sm.position).addScaledVector(sm.right, lat);
          tmp.y += this._crossSlope(sm, lat) + 0.006;
          buf.pos.push(tmp.x, tmp.y, tmp.z);
          buf.uv.push(side + 0.5, s / 2);
          buf.col.push(ink[0], ink[1], ink[2]);
        }
      }
      for (let r = 0; r < rowsUsed.length - 1; r++) {
        const i0 = buf.base + r * 2, i1 = i0 + 1, i2 = i0 + 2, i3 = i0 + 3;
        // Faces up whichever way the stripe runs; both windings are emitted for
        // the two-triangle quad by ordering on the +right column.
        buf.idx.push(i0, i1, i2, i1, i3, i2);
      }
      buf.base += rowsUsed.length * 2;
    };

    const WHITE = [1, 1, 1];
    const BLUE = [0.20, 0.36, 0.86];

    // Continuous edge lines, their outer edge exactly on the track limit.
    //
    // WHITE PAINT IS NOT ONE VALUE. Where the racing line runs out to the track
    // limit — every corner exit — twenty cars a lap drive across the paint and
    // scrub it back toward the tarmac; everywhere else it stays bright. Driving
    // the ink off the racing line's own proximity to the edge gets that for free
    // and puts the variation in the right places on any layout.
    for (const side of [-1, 1]) {
      const ink = (t, sm) => {
        const edge = side * (sm.width - 0.16);
        const crossed = smoothstep(2.8, 0.4, Math.abs(edge - sm.racing));
        const k = lerp(1, 0.66, crossed);
        return [k, k, k * 0.985];
      };
      // 16 cm in from the track limit, not 7: the kerb's inner lip lands at
      // `width - 0.04`, so at the old offset the kerb covered the edge line
      // completely and every kerbed corner had a kerb growing straight out of
      // bare tarmac with no track-limit line anywhere near it.
      stripe(0, this.length - 0.001, (t, sm) => side * (sm.width - 0.16), 0.14, ink, 1);
    }

    // Pit entry: the racing surface's edge line peels away to the pit lane,
    // which environment.js starts at s = -420 and lat = -(halfWidth + 4).
    const entryA = this.wrapS(-640), entryB = this.wrapS(-430);
    stripe(entryA, entryB, (t, sm) => lerp(-(sm.width - 0.07), -(this.halfWidth + 4.0), smoothstep(0, 1, t)), 0.16, WHITE, 1);
    // Hatching between the two: three chevron-ish stripes.
    for (let hI = 0; hI < 3; hI++) {
      const a = this.wrapS(-620 + hI * 62);
      stripe(a, this.wrapS(a + 44),
        (t, sm) => lerp(-(sm.width - 0.4), -(this.halfWidth + 3.0), smoothstep(0, 1, (hI + t) / 3.4)), 0.10, WHITE, 1);
    }
    // Pit exit: the blue line cars must not cross on their way back out.
    stripe(this.wrapS(150), this.wrapS(360),
      (t, sm) => lerp(-(this.halfWidth + 4.0), -(sm.width + 0.4), smoothstep(0, 1, t)), 0.18, BLUE, 1);

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(buf.col, 3));
    g.setIndex(buf.idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();

    const mat = assets.material('track/line', () => {
      const maps = assets.get('track/lineMaps', () => {
        const m = cloneMaps(paintedLine({ size: 512, wear: 0.58, edgeDirt: 1, key: 'track/line-worn' }));
        setRepeat(m, 1, 1);
        return m;
      });
      const mm = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(maps),
        vertexColors: true,
        roughness: 1, metalness: 0,
        envMapIntensity: 0.7,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
      });
      mm.normalScale.set(0.4, 0.4);
      return mm;
    });

    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'TrackLines';
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    return mesh;
  }

  // -- start / finish -------------------------------------------------------

  _buildStartLine() {
    const g = new THREE.Group();
    g.name = 'StartFinish';
    const n = this.samples.length;
    const tmp = new THREE.Vector3();

    // The line itself: a 0.6 m band across the full racing surface. It is
    // shorter than the sample step, so it has to be sampled continuously.
    {
      const pos = [], uv = [], idx = [];
      const rows = 3, COLS = 13;
      for (let r = 0; r < rows; r++) {
        const s = this.wrapS(-0.3 + (r / (rows - 1)) * 0.6);
        const sm = this.sampleAt(s);
        for (let c = 0; c < COLS; c++) {
          const lat = (-1 + (2 * c) / (COLS - 1)) * sm.width;
          tmp.copy(sm.position).addScaledVector(sm.right, lat).addScaledVector(UP, 0.007);
          tmp.y += this._crossSlope(sm, lat);
          pos.push(tmp.x, tmp.y, tmp.z);
          uv.push(c / (COLS - 1), r / (rows - 1));
        }
      }
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < COLS - 1; c++) {
          const a = r * COLS + c, b = a + 1, d = a + COLS, e = d + 1;
          idx.push(a, b, d, b, e, d);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      const mat = assets.material('track/startline', () => new THREE.MeshStandardMaterial({
        color: 0xf4f4ee, roughness: 0.66, metalness: 0,
        envMapIntensity: 0.8,
        polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5,
      }));
      const m = new THREE.Mesh(geo, mat);
      m.name = 'StartLine';
      m.receiveShadow = true;
      g.add(m);
    }

    // Painted grid boxes, one atlas cell per slot, merged into a single mesh.
    //
    // ROWS MUST ADVANCE WITH s. They used to run the other way (`slot.s - along`
    // with `along` increasing), which reversed the triangle winding against the
    // road's, so all twenty boxes faced DOWN into the tarmac and were back-face
    // culled: the grid shot had twenty cars sitting on completely unmarked
    // asphalt. v is flipped instead, since v = 0 is the ahead end of the cell.
    {
      const atlas = assets.texture('track/gridAtlas', gridBoxAtlas);
      const pos = [], uv = [], idx = [];
      let base = 0;
      const ROWS = 11, COLS = 7;
      for (let i = 0; i < 20; i++) {
        const slot = this.gridSlot(i);
        const cu = (i % GRID_COLS) / GRID_COLS, cv = Math.floor(i / GRID_COLS) / GRID_ROWS;
        for (let r = 0; r < ROWS; r++) {
          const t = r / (ROWS - 1);
          const s = this.wrapS(slot.s + (t - 0.5) * GRID_BOX_L);
          const sm = this.sampleAt(s);
          for (let c = 0; c < COLS; c++) {
            const across = (c / (COLS - 1) - 0.5) * GRID_BOX_W;
            const lat = slot.lateral + across;
            tmp.copy(sm.position).addScaledVector(sm.right, lat);
            tmp.y += this._crossSlope(sm, lat) + 0.009;
            pos.push(tmp.x, tmp.y, tmp.z);
            uv.push(cu + (c / (COLS - 1)) / GRID_COLS, cv + (1 - t) / GRID_ROWS);
          }
        }
        for (let r = 0; r < ROWS - 1; r++) {
          for (let c = 0; c < COLS - 1; c++) {
            const a = base + r * COLS + c, b = a + 1, d = a + COLS, e = d + 1;
            idx.push(a, b, d, b, e, d);
          }
        }
        base += ROWS * COLS;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      const mat = assets.material('track/gridbox', () => new THREE.MeshStandardMaterial({
        map: atlas,
        transparent: true,
        depthWrite: false,
        roughness: 0.7, metalness: 0,
        envMapIntensity: 0.7,
        polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -6,
      }));
      const m = new THREE.Mesh(geo, mat);
      m.name = 'GridBoxes';
      m.receiveShadow = true;
      g.add(m);
    }

    return g;
  }

  // -- sampling API ---------------------------------------------------------

  /** Wrap an arc-length value into [0, length). */
  wrapS(s) {
    const L = this.length;
    return ((s % L) + L) % L;
  }

  /** Nearest stored sample (no interpolation). */
  sampleIndex(s) {
    return Math.floor(this.wrapS(s) / this.step) % this.samples.length;
  }

  /**
   * Interpolated sample at arc length `s`.
   * @returns {{s:number, position:THREE.Vector3, tangent:THREE.Vector3, right:THREE.Vector3, up:THREE.Vector3, curvature:number, banking:number, racing:number, width:number}}
   */
  sampleAt(s, out) {
    const n = this.samples.length;
    const w = this.wrapS(s);
    const f = w / this.step;
    const i = Math.floor(f) % n;
    const t = f - Math.floor(f);
    const a = this.samples[i], b = this.samples[(i + 1) % n];
    const o = out ?? {
      position: new THREE.Vector3(), tangent: new THREE.Vector3(),
      right: new THREE.Vector3(), up: new THREE.Vector3(),
    };
    o.s = w;
    o.position.copy(a.position).lerp(b.position, t);
    o.tangent.copy(a.tangent).lerp(b.tangent, t).normalize();
    o.right.copy(a.right).lerp(b.right, t).normalize();
    o.up.copy(a.up).lerp(b.up, t).normalize();
    o.curvature = lerp(a.curvature, b.curvature, t);
    o.banking = lerp(a.banking, b.banking, t);
    o.racing = lerp(a.racing, b.racing, t);
    o.width = lerp(a.width, b.width, t);
    o.corner = a.corner;
    return o;
  }

  frameAt(s) { return this.sampleAt(s); }

  /** World point at (arc length, lateral offset, height above the surface). */
  pointAt(s, lateral = 0, lift = 0, out = new THREE.Vector3()) {
    const sm = this.sampleAt(s);
    out.copy(sm.position).addScaledVector(sm.right, lateral).addScaledVector(sm.up, lift);
    out.y += this._crossSlope(sm, lateral);
    return out;
  }

  curvatureAt(s) { return this.sampleAt(s).curvature; }
  racingLineOffset(s) { return this.sampleAt(s).racing; }
  racingLinePoint(s, lift = 0, out = new THREE.Vector3()) {
    const sm = this.sampleAt(s);
    return this.pointAt(s, sm.racing, lift, out);
  }

  /** Half-width of the racing surface at `s`, metres. */
  widthAt(s) { return this.sampleAt(s).width; }

  /** Centreline elevation at `s`, metres. */
  elevationAt(s) { return this.sampleAt(s).position.y; }

  /** Longitudinal gradient at `s` (rise over run; +ve = uphill). */
  gradientAt(s) {
    const t = this.sampleAt(s).tangent;
    return t.y / Math.max(1e-4, Math.hypot(t.x, t.z));
  }

  /** 0..1 braking demand at `s` from the quasi-static speed profile. */
  brakingAt(s) { return this.brakeProfile ? this.brakeProfile[this.sampleIndex(s)] : 0; }

  /** Reference speed at `s`, m/s (the line an ideal car would run). */
  speedAt(s) { return this.speedProfile ? this.speedProfile[this.sampleIndex(s)] : 80; }

  /**
   * What is under the wheels.
   * @returns {{type:string, grip:number, drag:number, rumble:number}}
   *   type is 'track' | 'kerb' | 'sausage' | 'verge' | 'runoff'
   */
  surfaceAt(s, lateral) {
    const sm = this.sampleAt(s);
    const al = Math.abs(lateral);
    if (al <= sm.width) return { type: 'track', grip: 1, drag: 0, rumble: 0 };
    const corner = this.cornerAt(s, 40);
    const kerbSide = corner ? (lateral > 0 ? 1 : -1) : 0;
    const onKerb = corner && al <= sm.width + 1.35;
    if (onKerb) {
      const sausage = corner.sausage && kerbSide === -corner.side && al > sm.width + 0.9;
      return sausage
        ? { type: 'sausage', grip: 0.55, drag: 0.30, rumble: 1.0 }
        : { type: 'kerb', grip: 0.88, drag: 0.05, rumble: 0.75 };
    }
    if (al <= this.halfWidth + VERGE) return { type: 'verge', grip: 0.94, drag: 0.02, rumble: 0.15 };
    return { type: 'runoff', grip: 0.72, drag: 0.10, rumble: 0.10 };
  }

  /** The corner whose arc contains `s`, within `slack` metres. */
  cornerAt(s, slack = 0) {
    const w = this.wrapS(s);
    for (const c of this.corners) {
      const a = this.wrapS(c.sIn - slack);
      const b = this.wrapS(c.sOut + slack);
      if (a < b ? (w >= a && w <= b) : (w >= a || w <= b)) return c;
    }
    return null;
  }

  /** The next corner at or after `s`. */
  nextCorner(s) {
    const w = this.wrapS(s);
    let best = null, bestD = Infinity;
    for (const c of this.corners) {
      const d = this.wrapS(c.sIn - w);
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
  }

  /**
   * Project a world position onto the track.
   * @param {THREE.Vector3} p
   * @param {number} [hintS] previous s — makes the search O(1)
   */
  nearest(p, hintS) {
    const n = this.samples.length;
    let bestI = 0, bestD = Infinity;

    if (hintS !== undefined) {
      const centre = this.sampleIndex(hintS);
      const span = 40; // +-80 m
      for (let d = -span; d <= span; d++) {
        const i = (centre + d + n) % n;
        const q = this.samples[i].position;
        const dd = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
        if (dd < bestD) { bestD = dd; bestI = i; }
      }
    } else {
      const cx = Math.floor(p.x / this._cell), cz = Math.floor(p.z / this._cell);
      let found = false;
      for (let r = 0; r <= 4 && !found; r++) {
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            if (r > 0 && Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const arr = this._grid.get(`${cx + dx},${cz + dz}`);
            if (!arr) continue;
            for (const i of arr) {
              const q = this.samples[i].position;
              const dd = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
              if (dd < bestD) { bestD = dd; bestI = i; found = true; }
            }
          }
        }
      }
      if (!found) {
        for (let i = 0; i < n; i++) {
          const q = this.samples[i].position;
          const dd = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
          if (dd < bestD) { bestD = dd; bestI = i; }
        }
      }
    }

    // Refine within the segment for a continuous s.
    const sm = this.samples[bestI];
    const d = _v.subVectors(p, sm.position);
    const along = d.dot(sm.tangent);
    const lateral = d.dot(sm.right);
    const s = this.wrapS(sm.s + along);
    const surface = this.pointAt(s, lateral, 0, _p);
    return { s, lateral, height: p.y - surface.y, surfaceY: surface.y, sample: sm };
  }

  /** True if a lateral offset is on the racing surface (excluding kerbs). */
  onTrack(lateral, s) {
    const hw = s === undefined ? this.halfWidth : this.sampleAt(s).width;
    return Math.abs(lateral) <= hw;
  }

  sectorOf(s) {
    const w = this.wrapS(s);
    if (w < this.sectorStarts[1]) return 0;
    if (w < this.sectorStarts[2]) return 1;
    return 2;
  }

  /** Is DRS permitted at this point for a car within a second of the one ahead? */
  drsZoneAt(s) {
    const w = this.wrapS(s);
    for (const z of this.drsZones) {
      if (z.startS < z.endS ? (w >= z.startS && w <= z.endS) : (w >= z.startS || w <= z.endS)) return z;
    }
    return null;
  }

  /** Starting grid slot `i` (0 = pole). Staggered, 8 m apart, alternating sides. */
  gridSlot(i) {
    const row = Math.floor(i / 2);
    const side = i % 2 === 0 ? -1 : 1;
    const s = this.wrapS(-18 - row * 8.4);
    const lateral = side * 3.0;
    const sm = this.sampleAt(s);
    return {
      s, lateral,
      position: this.pointAt(s, lateral, 0),
      heading: Math.atan2(-sm.tangent.x, -sm.tangent.z),
      tangent: sm.tangent.clone(),
    };
  }

  /** Sample the surface height under an arbitrary world XZ (for terrain blend). */
  surfaceHeightAt(x, z) {
    return this.nearest(_q.set(x, 0, z)).surfaceY;
  }
}

// Module-level scratch — never allocate inside the per-frame query path.
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
