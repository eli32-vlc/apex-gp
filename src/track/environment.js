/**
 * APEX GP — everything around the racing surface.
 *
 * The corridor model
 * ------------------
 * Every trackside object is placed off ONE per-sample corridor description
 * (`_computeCorridor`). For each circuit sample and each side we solve:
 *
 *     runoff[i]   metres of paved/gravel run-off beyond the road verge
 *     margin[i]   metres of grass between the run-off and the barrier
 *     barrier[i]  lateral distance of the barrier face from the centreline
 *     tail[i]     metres of sculpted grass kept beyond the barrier
 *     carve[i]    lateral extent the open-country terrain is held down to
 *     type[i]     ARMCO | TECPRO | TYRES | WALL
 *
 * The corridor is low-pass filtered along `s`, so the run-off breathes open at
 * fast corners and squeezes shut on the straights exactly like a real circuit,
 * and every consumer (run-off ribbon, grass verge, barrier, hoardings, catch
 * fence, terrain carve, grandstands, marshal posts) reads the same numbers.
 * That is what guarantees there are no gaps, steps or z-fights between them.
 *
 * Orientation rule for trackside furniture: a piece that must FACE the track
 * uses the basis `(-side*tangent, up, -side*right)`. That is right-handed for
 * both sides (a basis of `(tangent, up, -right)` is mirrored and silently
 * corrupts `setFromRotationMatrix`).
 *
 * Everything repeated is instanced or merged; the trackside furniture is cut
 * into arcs (`CHUNKS`) so the frustum can actually reject most of it.
 *
 * PUBLIC API
 *   new Environment(circuit, { detail })
 *   env.build()               -> THREE.Group
 *   env.update(dt)            crowd / flag / grass animation (call per frame)
 *   env.group
 *   env.terrainHeightAt(x, z) -> y
 *   env.corridorAt(s, side)   -> { runoff, margin, barrier, tail, type }
 *   env.setStartLights(n)     0..5 columns lit, 0 = all out (race start)
 *   env.grandstands / env.barriers / env.crowd / env.startLights
 */

import * as THREE from 'three';
import { assets, mergeGeometries, setShadows } from '../core/assets.js';
import {
  grass, gravel, concrete, asphalt, brushedMetal,
  crowdSprite, CROWD_COLS, CROWD_ROWS, foliageSprite,
  mapsToMaterial, setRepeat, cloneMaps,
} from '../textures/procedural.js';
import { makeRng, hashSeed, clamp, lerp, smoothstep, fbm, ridged } from '../core/rng.js';

const UP = new THREE.Vector3(0, 1, 0);

// Barrier kinds.
const ARMCO = 0, TECPRO = 1, TYRES = 2, WALL = 3;

/** Trackside furniture is split into this many arcs so it can frustum-cull. */
const CHUNKS = 14;

/**
 * Advertising geometry. The board texture is painted as 4:1 panels, so a panel
 * MUST occupy `HOARD_H * 4` metres of world or the typography stretches. Every
 * u scale applied to a board texture is derived from these three numbers.
 */
const HOARD_H = 1.20;
const HOARD_PANELS = 8;
const HOARD_REPEAT = HOARD_H * 4 * HOARD_PANELS;   // 38.4 m

/** Metres between debris-fence line posts. Real circuits: 10–14 m. */
const FENCE_POST_SPACING = 12.0;
/** Metres of real fence per debris-mesh texture tile. */
const FENCE_TILE = 0.8;

/** Default metres past the barrier that the sculpted grass verge keeps running. */
const VERGE_TAIL = 16;
/** How far below the road the open-country terrain grid sits. */
const CARVE_DEPTH = 0.45;
/** Drop of the verge across its own width — meets the terrain 2 cm proud. */
const VERGE_DROP = CARVE_DEPTH - 0.035;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _fa = new THREE.Vector3();
const _fb = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _col = new THREE.Color();

// ---------------------------------------------------------------------------
// Geometry kit
// ---------------------------------------------------------------------------

/**
 * Accumulates transformed primitives into one vertex-coloured geometry, with
 * UVs scaled by world size so a 2 m concrete tile stays a 2 m tile whatever the
 * box dimensions are.
 */
class Kit {
  constructor(uvScale = 0.5) {
    this.pos = []; this.nrm = []; this.uv = []; this.col = []; this.idx = [];
    this.uvScale = uvScale;
  }

  add(geo, { x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, colour = 0xffffff, uv = null, dispose = false } = {}) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    const m = new THREE.Matrix4()
      .makeRotationFromEuler(new THREE.Euler(rx, ry, rz))
      .setPosition(x, y, z);
    const p = g.attributes.position.array;
    const na = g.attributes.normal.array;
    const ua = g.attributes.uv ? g.attributes.uv.array : null;
    const base = this.pos.length / 3;
    const nrmM = new THREE.Matrix3().getNormalMatrix(m);
    const c = _col.set(colour);
    const su = uv ? uv[0] : this.uvScale;
    const sv = uv ? uv[1] : this.uvScale;
    for (let i = 0; i < p.length; i += 3) {
      _v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
      this.pos.push(_v.x, _v.y, _v.z);
      _v.set(na[i], na[i + 1], na[i + 2]).applyMatrix3(nrmM).normalize();
      this.nrm.push(_v.x, _v.y, _v.z);
      const j = (i / 3) * 2;
      this.uv.push((ua ? ua[j] : 0) * su, (ua ? ua[j + 1] : 0) * sv);
      this.col.push(c.r, c.g, c.b);
    }
    for (let i = 0; i < p.length / 3; i++) this.idx.push(base + i);
    if (g !== geo) g.dispose();
    if (dispose) geo.dispose();
    return this;
  }

  /** Axis-aligned box: UVs proportional to face size. */
  box(w, h, d, o = {}) {
    const g = new THREE.BoxGeometry(w, h, d);
    this.add(g, { ...o, uv: o.uv ?? [Math.max(w, d) * this.uvScale, h * this.uvScale], dispose: true });
    return this;
  }

  cyl(r, h, seg, o = {}) {
    const g = new THREE.CylinderGeometry(r, o.r2 ?? r, h, seg, 1);
    this.add(g, { ...o, uv: o.uv ?? [r * 6 * this.uvScale, h * this.uvScale], dispose: true });
    return this;
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

// ---------------------------------------------------------------------------
// Canvas textures — sponsor boards, signage, flags, chain link, grass tufts
// ---------------------------------------------------------------------------

/**
 * Sponsor identities. Each one is a *brand*, not a colour swatch: a wordmark, a
 * strapline, a palette and one of six geometric marks. The board painter below
 * composes them with a real typographic grid, so no two panels on a strip look
 * alike and none of them is ever mirrored.
 *
 * Values are chosen for a board photographed in direct sun — mid-value grounds,
 * near-white (not pure white) inks. Saturated primaries clip the moment the
 * exposure meter sees a bright sky.
 */
const SPONSORS = [
  { n: 'APEX', s: 'MOTORSPORT', bg: '#9e1f28', fg: '#f6f2ec', ac: '#e8bd3a', mark: 0 },
  { n: 'VELOCE', s: 'ENERGY', bg: '#173a63', fg: '#eef3f9', ac: '#f0c23c', mark: 1 },
  { n: 'KRONOS', s: 'CHRONOGRAPH', bg: '#20242a', fg: '#e4e1da', ac: '#d4682e', mark: 2 },
  { n: 'NITRO', s: 'FUELS', bg: '#cbc632', fg: '#20220f', ac: '#20220f', mark: 3 },
  { n: 'HALCYON', s: 'AVIATION', bg: '#15776d', fg: '#eef7f4', ac: '#9adcd0', mark: 4 },
  { n: 'ZENITH', s: 'PRIVATE BANK', bg: '#e3e0d8', fg: '#1d2c4d', ac: '#a8262f', mark: 5 },
  { n: 'OCTANE', s: 'LUBRICANTS', bg: '#4b3072', fg: '#f0ecf6', ac: '#f0aa46', mark: 1 },
  { n: 'AERON', s: 'TYRES', bg: '#1c5f94', fg: '#eef4f9', ac: '#f3f6f8', mark: 4 },
  { n: 'PRIMA', s: 'TELECOM', bg: '#9c2130', fg: '#f4efea', ac: '#eccfa6', mark: 0 },
  { n: 'VORTEX', s: 'SYSTEMS', bg: '#242a30', fg: '#e2e8e4', ac: '#46b478', mark: 2 },
  { n: 'CIRRUS', s: 'CLOUD', bg: '#c8762a', fg: '#241706', ac: '#f7e9d2', mark: 3 },
  { n: 'MERIDIAN', s: 'PETROLEUM', bg: '#143a56', fg: '#d6e6f0', ac: '#6cb4d8', mark: 5 },
  { n: 'STRATA', s: 'COMPOSITES', bg: '#3b4147', fg: '#e9ecee', ac: '#c8a24a', mark: 2 },
  { n: 'LUMEN', s: 'OPTICS', bg: '#dedbd2', fg: '#26303a', ac: '#2f7fb8', mark: 4 },
  { n: 'FORGE', s: 'INDUSTRIES', bg: '#6d3220', fg: '#f2e8de', ac: '#e0a04a', mark: 3 },
  { n: 'ATLAS', s: 'LOGISTICS', bg: '#1f4f3c', fg: '#e8f1ec', ac: '#e6c552', mark: 5 },
];

const DISPLAY = '"Helvetica Neue", "Arial Narrow", Helvetica, Arial, sans-serif';

/** Six geometric brand marks, drawn into a box of side `r*2` centred on cx,cy. */
function drawMark(ctx, kind, cx, cy, r, fill, accent) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  if (kind === 0) {                              // stacked chevrons
    ctx.fillStyle = fill;
    for (let i = 0; i < 3; i++) {
      const y = -r + i * r * 0.72;
      ctx.beginPath();
      ctx.moveTo(-r, y + r * 0.44); ctx.lineTo(0, y - r * 0.10); ctx.lineTo(r, y + r * 0.44);
      ctx.lineTo(r, y + r * 0.72); ctx.lineTo(0, y + r * 0.18); ctx.lineTo(-r, y + r * 0.72);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = i === 0 ? accent : fill;
    }
  } else if (kind === 1) {                       // ring with a cut quadrant
    ctx.strokeStyle = fill; ctx.lineWidth = r * 0.30;
    ctx.beginPath(); ctx.arc(0, 0, r * 0.72, -Math.PI * 0.62, Math.PI * 1.24); ctx.stroke();
    ctx.fillStyle = accent;
    ctx.beginPath(); ctx.arc(0, 0, r * 0.30, 0, Math.PI * 2); ctx.fill();
  } else if (kind === 2) {                       // hexagon shield
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 - Math.PI / 2;
      ctx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(-r * 0.34, r * 0.30); ctx.lineTo(0, -r * 0.46); ctx.lineTo(r * 0.34, r * 0.30);
    ctx.closePath(); ctx.fill();
  } else if (kind === 3) {                       // speed bars
    ctx.fillStyle = fill;
    for (let i = 0; i < 4; i++) {
      const w = r * (2.0 - i * 0.34);
      ctx.fillRect(-r + i * r * 0.14, -r + i * r * 0.52, w, r * 0.30);
      if (i === 1) ctx.fillStyle = accent;
      if (i === 2) ctx.fillStyle = fill;
    }
  } else if (kind === 4) {                       // delta wing
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(-r, r * 0.8); ctx.lineTo(0, -r); ctx.lineTo(r, r * 0.8);
    ctx.lineTo(r * 0.34, r * 0.8); ctx.lineTo(0, -r * 0.12); ctx.lineTo(-r * 0.34, r * 0.8);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = accent;
    ctx.fillRect(-r * 0.20, r * 0.30, r * 0.40, r * 0.5);
  } else {                                       // compass square
    ctx.strokeStyle = fill; ctx.lineWidth = r * 0.24;
    ctx.strokeRect(-r * 0.80, -r * 0.80, r * 1.6, r * 1.6);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(0, -r * 0.52); ctx.lineTo(r * 0.40, 0); ctx.lineTo(0, r * 0.52); ctx.lineTo(-r * 0.40, 0);
    ctx.closePath(); ctx.fill();
  }
  ctx.restore();
}

/** Shrink a font until the string fits `maxW`; returns the size actually used. */
function fitFont(ctx, text, maxW, weight, px, tracking = 0) {
  let size = px;
  for (let guard = 0; guard < 64; guard++) {
    ctx.letterSpacing = `${(tracking * size).toFixed(2)}px`;
    ctx.font = `${weight} ${size}px ${DISPLAY}`;
    if (ctx.measureText(text).width <= maxW || size <= 7) break;
    size -= Math.max(1, Math.round(size * 0.045));
  }
  return size;
}

/**
 * One sponsor board, painted into (x, y, w, h) with six alternating layouts.
 *
 * Every layout is built on the same grid — a 6 % gutter, a cap-height band in
 * the upper two thirds, a strapline band under it — which is what makes a run
 * of them read as a row of *different* boards rather than as noise.
 */
function drawSponsorPanel(ctx, x, y, w, h, sp, layout, rng) {
  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  ctx.translate(x, y);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const g = w * 0.055;                   // gutter
  ctx.fillStyle = sp.bg;
  ctx.fillRect(0, 0, w, h);

  const text = (str, tx, ty, weight, px, tracking, colour, align = 'left') => {
    const size = fitFont(ctx, str, w - tx - g, weight, px, tracking);
    ctx.fillStyle = colour;
    ctx.textAlign = align;
    ctx.fillText(str, tx, ty);
    ctx.textAlign = 'left';
    ctx.letterSpacing = '0px';
    return size;
  };

  if (layout === 0) {
    // Wordmark over a rule, strapline beneath; ghosted monogram at the right.
    ctx.save();
    ctx.globalAlpha = 0.10;
    ctx.fillStyle = sp.fg;
    ctx.font = `900 ${h * 1.5}px ${DISPLAY}`;
    ctx.textAlign = 'right';
    ctx.fillText(sp.n[0], w - g * 0.4, h * 1.16);
    ctx.restore();
    text(sp.n, g, h * 0.60, 800, h * 0.50, 0.005, sp.fg);
    ctx.fillStyle = sp.ac;
    ctx.fillRect(g, h * 0.68, w * 0.42, Math.max(2, h * 0.035));
    text(sp.s, g, h * 0.90, 600, h * 0.16, 0.22, sp.fg);
  } else if (layout === 1) {
    // Mark, hairline divider, wordmark + strapline stack.
    const r = h * 0.26;
    drawMark(ctx, sp.mark, g + r, h * 0.5, r, sp.fg, sp.ac);
    ctx.fillStyle = sp.fg;
    ctx.globalAlpha = 0.45;
    ctx.fillRect(g + r * 2 + w * 0.035, h * 0.18, Math.max(1, w * 0.004), h * 0.64);
    ctx.globalAlpha = 1;
    const tx = g + r * 2 + w * 0.075;
    text(sp.n, tx, h * 0.58, 800, h * 0.42, 0.01, sp.fg);
    text(sp.s, tx, h * 0.84, 600, h * 0.15, 0.20, sp.ac);
  } else if (layout === 2) {
    // Diagonal accent field behind a left-set wordmark.
    ctx.fillStyle = sp.ac;
    ctx.globalAlpha = 0.92;
    ctx.beginPath();
    ctx.moveTo(w * 0.58, 0); ctx.lineTo(w, 0); ctx.lineTo(w, h); ctx.lineTo(w * 0.42, h);
    ctx.closePath(); ctx.fill();
    ctx.globalAlpha = 1;
    text(sp.n, g, h * 0.64, 800, h * 0.46, 0.005, sp.fg);
    ctx.save();
    ctx.beginPath(); ctx.moveTo(w * 0.58, 0); ctx.lineTo(w, 0); ctx.lineTo(w, h); ctx.lineTo(w * 0.42, h);
    ctx.closePath(); ctx.clip();
    drawMark(ctx, sp.mark, w * 0.78, h * 0.5, h * 0.30, sp.bg, sp.fg);
    ctx.restore();
  } else if (layout === 3) {
    // Framed, centred, wide-tracked wordmark — the classic hoarding.
    ctx.strokeStyle = sp.fg;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = Math.max(2, h * 0.035);
    ctx.strokeRect(g * 0.6, h * 0.11, w - g * 1.2, h * 0.78);
    ctx.globalAlpha = 1;
    text(sp.n, w / 2, h * 0.58, 800, h * 0.42, 0.11, sp.fg, 'center');
    text(sp.s, w / 2, h * 0.80, 600, h * 0.13, 0.30, sp.ac, 'center');
  } else if (layout === 4) {
    // Monogram block on the left, stacked lockup on the right.
    const bw = w * 0.20;
    ctx.fillStyle = sp.ac;
    ctx.fillRect(0, 0, bw, h);
    ctx.fillStyle = sp.bg;
    ctx.font = `900 ${h * 0.66}px ${DISPLAY}`;
    ctx.textAlign = 'center';
    ctx.fillText(sp.n[0], bw / 2, h * 0.72);
    ctx.textAlign = 'left';
    const tx = bw + w * 0.05;
    text(sp.n, tx, h * 0.55, 800, h * 0.40, 0.02, sp.fg);
    text(sp.s, tx, h * 0.82, 600, h * 0.155, 0.18, sp.fg);
  } else {
    // Wordmark over an accent chevron strip.
    text(sp.n, g, h * 0.58, 800, h * 0.48, 0.03, sp.fg);
    const sy = h * 0.72, sh = h * 0.20;
    ctx.save();
    ctx.beginPath(); ctx.rect(0, sy, w, sh); ctx.clip();
    ctx.fillStyle = sp.ac;
    for (let i = -1; i * sh * 1.6 < w + sh * 2; i++) {
      const px = i * sh * 1.6;
      ctx.beginPath();
      ctx.moveTo(px, sy + sh); ctx.lineTo(px + sh * 0.8, sy);
      ctx.lineTo(px + sh * 1.5, sy); ctx.lineTo(px + sh * 0.7, sy + sh);
      ctx.closePath(); ctx.fill();
    }
    ctx.restore();
    drawMark(ctx, sp.mark, w - g - h * 0.24, h * 0.34, h * 0.22, sp.fg, sp.ac);
  }

  // Shared finishing: soft vertical light, a printed-vinyl sheen, a seam.
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,255,255,0.13)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0.00)');
  grad.addColorStop(1, 'rgba(0,0,0,0.20)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  if (rng) {
    ctx.fillStyle = `rgba(0,0,0,${(0.02 + rng() * 0.05).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.fillStyle = 'rgba(0,0,0,0.42)';
  ctx.fillRect(w - Math.max(2, w * 0.006), 0, Math.max(2, w * 0.006), h);
  ctx.fillStyle = 'rgba(0,0,0,0.30)';
  ctx.fillRect(0, h - Math.max(2, h * 0.03), w, Math.max(2, h * 0.03));
  ctx.restore();
}

/**
 * A strip of `panels` distinct sponsor boards.
 *
 * `aspect` is the WORLD aspect (width / height) of one panel — the caller is
 * responsible for mapping exactly `panels` panels across `panels * aspect *
 * boardHeight` metres, which is what keeps the typography unsquashed. Text is
 * only ever drawn left-to-right; the *geometry* is what has to avoid showing
 * the back face (see `_buildTrackside`).
 */
function boardTexture(key, opts = {}) {
  const { panels = 8, aspect = 4, seed = 7, height = 128 } = opts;
  const pw = Math.round(height * aspect);
  return canvasTexture(key, pw * panels, height, (ctx, w, h) => {
    const rng = makeRng(hashSeed(key, seed));
    const order = SPONSORS.map((s, i) => ({ s, k: rng() + i * 1e-4 }))
      .sort((a, b) => a.k - b.k).map((o) => o.s);
    const used = [];
    for (let i = 0; i < panels; i++) {
      const sp = order[i % order.length];
      // Never repeat a layout back-to-back — that is what made the old strip
      // read as one texture tiled, rather than as a row of hired boards.
      let lay = Math.floor(rng() * 6);
      if (lay === used[i - 1]) lay = (lay + 1 + Math.floor(rng() * 5)) % 6;
      used.push(lay);
      drawSponsorPanel(ctx, i * pw, 0, pw, h, sp, lay, rng);
    }
  });
}

/** Bold single-word run-off / kerb-side sponsor paint, seen from a low angle. */
function trackPaintTexture(key, sp) {
  return canvasTexture(key, 1024, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = sp.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    fitFont(ctx, sp.n, w * 0.92, 800, h * 0.72, 0.02);
    ctx.fillText(sp.n, w / 2, h * 0.52);
    ctx.letterSpacing = '0px';
    // Chew the paint up so it reads as sprayed, not decalled.
    const r = makeRng(hashSeed(key, 3));
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 900; i++) {
      const rad = 1 + r() * 7;
      ctx.globalAlpha = 0.06 + r() * 0.35;
      ctx.beginPath();
      ctx.arc(r() * w, r() * h, rad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }, { wrapS: THREE.ClampToEdgeWrapping });
}

function canvasTexture(key, w, h, draw, o = {}) {
  return assets.texture(key, () => {
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    draw(cv.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = o.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    t.wrapS = o.wrapS ?? THREE.RepeatWrapping;
    t.wrapT = o.wrapT ?? THREE.ClampToEdgeWrapping;
    t.anisotropy = 8;
    t.needsUpdate = true;
    return t;
  });
}

/**
 * Debris-fence mesh. One tile = 0.8 m of real fence, so a 512 tile puts the
 * 50 mm chain-link aperture at 32 px and the 3.2 mm wire at just over 2 px.
 *
 * The wire is DARK. Galvanised steel at 12 % screen coverage is a grey haze in
 * a photograph, never a white grid — the old 4.4 px wire at 27 % coverage in a
 * near-white tint is exactly what made this read as a picket fence.
 */
function fenceTexture() {
  return assets.texture('env/fenceTex', () => {
    const S = 512;
    const px = new Uint8Array(S * S * 4);
    const CELL = 32;              // 50 mm aperture
    const wire = 1.45;            // 4 mm wire
    const half = CELL / 2;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = (y * S + x) * 4;
        const a1 = (x + y) % CELL, a2 = (x - y + S * 2) % CELL;
        const d1 = Math.min(a1, CELL - a1);
        const d2 = Math.min(a2, CELL - a2);
        const m1 = clamp(wire - d1 + 0.5, 0, 1);
        const m2 = clamp(wire - d2 + 0.5, 0, 1);
        // Which family sits on top alternates every knuckle — that weave is the
        // only thing that stops a diagonal grid looking printed.
        const over = ((x + y) % (CELL * 2) < CELL) ? 1 : 0;
        // Line posts carry a 6 mm tension cable top and bottom of each panel.
        const cy = Math.min(y % (S / 2), (S / 2) - (y % (S / 2)));
        const cable = clamp(2.0 - cy, 0, 1);
        const a = Math.max(Math.max(m1, m2), cable * 0.92);
        const lit = cable > 0.4 ? 0.92 : (over ? (m1 > m2 ? 1.0 : 0.62) : (m2 > m1 ? 1.0 : 0.62));
        px[i] = 118 * lit; px[i + 1] = 124 * lit; px[i + 2] = 130 * lit;
        px[i + 3] = Math.round(clamp(a, 0, 1) * 255);
      }
    }
    const t = new THREE.DataTexture(px, S, S, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 16;
    t.needsUpdate = true;
    return t;
  });
}

function signTexture(key, draw) {
  return canvasTexture(key, 512, 256, draw, { wrapS: THREE.ClampToEdgeWrapping });
}

/** 4-cell flag sheet: yellow, blue, chequered, team. */
function flagTexture() {
  return canvasTexture('env/flags', 512, 128, (ctx, w, h) => {
    const cw = w / 4;
    ctx.fillStyle = '#f5d200'; ctx.fillRect(0, 0, cw, h);
    ctx.fillStyle = '#1257d8'; ctx.fillRect(cw, 0, cw, h);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(cw * 2, 0, cw, h);
    ctx.fillStyle = '#101010';
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        if ((x + y) % 2) ctx.fillRect(cw * 2 + (x * cw) / 8, (y * h) / 8, cw / 8, h / 8);
      }
    }
    ctx.fillStyle = '#d81f2a'; ctx.fillRect(cw * 3, 0, cw, h);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(cw * 3, h * 0.38, cw, h * 0.24);
  }, { wrapS: THREE.ClampToEdgeWrapping });
}

/**
 * A card of real grass blades — tapered, leaning, individually shaded, in the
 * desaturated yellow-green a mown circuit verge actually is.
 *
 * `dry` slides the whole card from turf toward straw so a scatter can mix the
 * two without a second texture. Blades are drawn as filled tapers rather than
 * strokes so the silhouette keeps a point at the tip when it mips down.
 */
function bladeCardTexture(key, dry) {
  return canvasTexture(key, 256, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const r = makeRng(hashSeed(key, 17));
    const blades = 34;
    const order = [];
    for (let i = 0; i < blades; i++) order.push(r());
    order.sort();
    for (let i = 0; i < blades; i++) {
      const depth = i / (blades - 1);              // back to front
      const x0 = w * (0.06 + r() * 0.88);
      const lean = (r() - 0.5) * w * 0.55;
      const len = h * (0.30 + Math.pow(r(), 0.7) * 0.66);
      const wide = w * (0.014 + r() * 0.020);
      // Yellow-green: G leads, R close behind, B far back. Depth darkens.
      const v = (0.30 + r() * 0.30) * (0.55 + depth * 0.55);
      const d = clamp(dry + (r() - 0.5) * 0.35, 0, 1);
      const cr = Math.round(255 * v * lerp(0.62, 1.02, d));
      const cg = Math.round(255 * v * lerp(1.00, 0.96, d));
      const cb = Math.round(255 * v * lerp(0.34, 0.56, d));
      const tipX = x0 + lean, tipY = h - len;
      const midX = x0 + lean * 0.30, midY = h - len * 0.58;
      const grad = ctx.createLinearGradient(x0, h, tipX, tipY);
      grad.addColorStop(0, `rgb(${Math.round(cr * 0.45)},${Math.round(cg * 0.45)},${Math.round(cb * 0.45)})`);
      grad.addColorStop(0.45, `rgb(${cr},${cg},${cb})`);
      grad.addColorStop(1, `rgb(${Math.min(255, Math.round(cr * 1.25))},${Math.min(255, Math.round(cg * 1.18))},${Math.round(cb * 1.1)})`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(x0 - wide, h);
      ctx.quadraticCurveTo(midX - wide * 0.55, midY, tipX, tipY);
      ctx.quadraticCurveTo(midX + wide * 0.55, midY, x0 + wide, h);
      ctx.closePath();
      ctx.fill();
    }
    // A little litter at the base so the card does not float on the ground.
    ctx.globalAlpha = 0.55;
    for (let i = 0; i < 26; i++) {
      const bx = w * r(), by = h - h * 0.05 * r();
      ctx.fillStyle = `rgb(${70 + Math.floor(r() * 40)},${70 + Math.floor(r() * 45)},${36 + Math.floor(r() * 24)})`;
      ctx.fillRect(bx, by, 2 + r() * 5, 1 + r() * 2);
    }
    ctx.globalAlpha = 1;
  }, { wrapS: THREE.ClampToEdgeWrapping });
}

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const CROWD_VERT = /* glsl */ `
attribute vec2 aCell;
attribute vec3 aTint;
attribute float aPhase;
uniform float uTime;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
#include <fog_pars_vertex>
void main() {
  vUv = aCell + uv * vec2( ${(1 / CROWD_COLS).toFixed(6)}, ${(1 / CROWD_ROWS).toFixed(6)} );
  vTint = aTint;
  float t = uTime * 1.9 + aPhase * 6.2831;
  float jump = pow( max( sin( t ), 0.0 ), 3.0 );
  vec3 p = position;
  p.x += sin( uTime * 1.1 + aPhase * 12.0 ) * 0.04;
  vec4 world = instanceMatrix * vec4( p, 1.0 );
  world.y += jump * 0.15;
  vec4 mvPosition = modelViewMatrix * world;
  vShade = 0.66 + 0.34 * uv.y;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const CROWD_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLight;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
#include <fog_pars_fragment>
void main() {
  vec4 t = texture2D( uMap, vUv );
  if ( t.a < 0.4 ) discard;
  vec3 c = t.rgb * mix( vec3( 1.0 ), vTint, 0.6 );
  gl_FragColor = vec4( c * uLight * vShade, 1.0 );
  #include <fog_fragment>
}
`;

const FLAG_VERT = /* glsl */ `
attribute float aPhase;
attribute float aCell;
uniform float uTime;
varying vec2 vUv;
#include <fog_pars_vertex>
void main() {
  vUv = vec2( ( aCell + uv.x ) * 0.25, uv.y );
  vec3 p = position;
  float w = uv.x;
  p.z += sin( uTime * 6.0 + aPhase * 6.2831 + w * 7.0 ) * 0.30 * w * w;
  p.y += sin( uTime * 4.3 + aPhase * 3.1 + w * 5.0 ) * 0.10 * w;
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const FLAG_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLight;
varying vec2 vUv;
#include <fog_pars_fragment>
void main() {
  vec4 t = texture2D( uMap, vUv );
  gl_FragColor = vec4( t.rgb * uLight, 1.0 );
  #include <fog_fragment>
}
`;

/**
 * Instanced grass cards.
 *
 * The card SHRINKS with view distance instead of fading: an alpha ramp on a
 * discard-based material either pops or needs sorting, whereas collapsing the
 * quad toward its own root is free, order-independent, and lets the textured
 * ground take over seamlessly. `uFade = (start, end)` in metres.
 */
const TUFT_VERT = /* glsl */ `
attribute vec3 aTint;
attribute float aPhase;
uniform float uTime;
uniform vec2 uFade;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
#include <fog_pars_vertex>
void main() {
  vUv = uv;
  vec4 root = instanceMatrix * vec4( 0.0, 0.0, 0.0, 1.0 );
  float dist = -( modelViewMatrix * root ).z;
  float keep = 1.0 - smoothstep( uFade.x, uFade.y, dist );
  vec3 p = position;
  float bend = uv.y * uv.y;
  float w = sin( uTime * 1.7 + aPhase * 6.2831 ) * 0.5 + sin( uTime * 3.3 + aPhase * 11.0 ) * 0.2;
  p.x += w * 0.16 * bend;
  p.z += w * 0.10 * bend;
  p *= keep;
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
  // Blades are dark at the root and catch the sky at the tip.
  vShade = 0.34 + 0.66 * uv.y;
  vTint = aTint;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const TUFT_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLight;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
#include <fog_pars_fragment>
void main() {
  vec4 t = texture2D( uMap, vUv );
  if ( t.a < 0.42 ) discard;
  gl_FragColor = vec4( t.rgb * vTint * uLight * vShade, 1.0 );
  #include <fog_fragment>
}
`;

/** Kills visible tiling by blending the albedo at incommensurate scales. */
function breakTiling(mat, macro = 0.173, low = 0.041, strength = 0.45) {
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      /* glsl */ `
      #include <map_fragment>
      {
        vec3 macroC = texture2D( map, vMapUv * ${macro.toFixed(4)} ).rgb;
        float lowV = texture2D( map, vMapUv * ${low.toFixed(4)} ).g;
        diffuseColor.rgb = mix( diffuseColor.rgb, macroC, ${strength.toFixed(3)} );
        diffuseColor.rgb *= 0.80 + 0.44 * lowV;
      }`
    );
  };
  mat.customProgramCacheKey = () => `env-tilebreak-${macro}-${low}`;
  return mat;
}

/**
 * Turf grade — the single most important thing in the whole trackside frame.
 *
 * The shared `grass()` generator bakes a saturated primary green (albedo ratios
 * around R 0.42 : G 1.00 : B 0.26). Real circuit grass in sun is a *desaturated
 * yellow-green*, roughly R 0.72 : G 1.00 : B 0.45, and it is not one colour: it
 * runs from a cold shadowed olive in the sward to bleached straw on the crowns.
 * So instead of tinting the texture — which only slides the same hue around —
 * this throws the baked albedo's *luminance* through a three-stop turf ramp and
 * keeps only its spatial detail.
 *
 * On top of that: mown stripes (a mower lays the blades toward or away from you
 * and the reflectance genuinely differs by ~12 %), two octaves of colour macro
 * so a 400 m field is not one flat card, and an optional darkening toward the
 * barrier where the machine cannot reach and the grass sits in shadow.
 *
 *   stripe.x  metres per stripe (0 disables)
 *   stripe.y  0 = stripes run along UV.y (lateral bands), 1 = along UV.x
 */
function turfGrade(mat, o = {}) {
  const shadow = new THREE.Color(o.shadow ?? 0x39441f);
  const mid = new THREE.Color(o.mid ?? 0x66703a);
  const dry = new THREE.Color(o.dry ?? 0xa1a267);
  const stripeM = o.stripeMetres ?? 0;
  const stripeAxis = o.stripeAxis ?? 0;
  const stripeAmt = o.stripeAmount ?? 0.11;
  const uvPerMetre = o.uvPerMetre ?? (1 / 3);
  const macroA = o.macroA ?? 0.0135;
  const macroB = o.macroB ?? 0.0018;
  const key = `turf-${o.key ?? 'a'}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTurfShadow = { value: shadow };
    shader.uniforms.uTurfMid = { value: mid };
    shader.uniforms.uTurfDry = { value: dry };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTurfW;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvTurfW = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform vec3 uTurfShadow;
uniform vec3 uTurfMid;
uniform vec3 uTurfDry;
varying vec3 vTurfW;
float turfNoise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  vec4 h = fract( sin( vec4(
    dot( i, vec2( 127.1, 311.7 ) ),
    dot( i + vec2( 1.0, 0.0 ), vec2( 127.1, 311.7 ) ),
    dot( i + vec2( 0.0, 1.0 ), vec2( 127.1, 311.7 ) ),
    dot( i + vec2( 1.0, 1.0 ), vec2( 127.1, 311.7 ) ) ) ) * 43758.5453 );
  return mix( mix( h.x, h.y, f.x ), mix( h.z, h.w, f.x ), f.y );
}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
{
  // Spatial detail only — the baked hue is thrown away.
  float turfL = dot( diffuseColor.rgb, vec3( 0.32, 0.55, 0.13 ) );
  // Blend in a far-out-of-phase sample of the same tile: kills the repeat
  // without a second texture and without washing the blade detail out.
  turfL = mix( turfL, dot( texture2D( map, vMapUv * 0.1730 ).rgb, vec3( 0.32, 0.55, 0.13 ) ), 0.42 );
  turfL *= 0.80 + 0.40 * dot( texture2D( map, vMapUv * 0.0410 ).rgb, vec3( 0.32, 0.55, 0.13 ) ) * 3.0;
  float t = clamp( turfL * 3.0, 0.0, 1.0 );
  vec3 turf = t < 0.5
    ? mix( uTurfShadow, uTurfMid, t * 2.0 )
    : mix( uTurfMid, uTurfDry, ( t - 0.5 ) * 2.0 );

  // Two octaves of patchiness: parched crowns, damp hollows, mower misses.
  float m1 = turfNoise( vTurfW.xz * ${macroA.toFixed(5)} );
  float m2 = turfNoise( vTurfW.xz * ${macroB.toFixed(5)} + 31.7 );
  float m3 = turfNoise( vTurfW.xz * 0.115 + 7.3 );
  turf = mix( turf, uTurfDry, clamp( ( m1 * 0.80 + m2 * 0.70 - 0.52 ) * 1.9, 0.0, 0.80 ) );
  turf = mix( turf, uTurfShadow, clamp( ( 0.52 - m1 * 0.60 - m2 * 0.55 ) * 1.7, 0.0, 0.62 ) );
  turf *= 0.86 + 0.28 * m3;
  diffuseColor.rgb = turf;
${stripeM > 0 ? `
  float sAxis = ${stripeAxis ? 'vMapUv.x' : 'vMapUv.y'} / ${uvPerMetre.toFixed(6)};
  float band = floor( sAxis / ${stripeM.toFixed(3)} );
  float edge = fract( sAxis / ${stripeM.toFixed(3)} );
  float lit = mod( band, 2.0 ) < 1.0 ? 1.0 : -1.0;
  // Soft roll at the stripe edge: a cylinder mower leaves a blurred join.
  float soft = smoothstep( 0.0, 0.10, edge ) * ( 1.0 - smoothstep( 0.90, 1.0, edge ) );
  diffuseColor.rgb *= 1.0 + lit * ${stripeAmt.toFixed(3)} * ( 0.35 + 0.65 * soft );
` : ''}
}`);
  };
  mat.customProgramCacheKey = () => key;
  return mat;
}

function spriteMaterial(map, uTime, light = 1.18) {
  return new THREE.ShaderMaterial({
    uniforms: Object.assign({}, THREE.UniformsLib.fog, {
      uMap: { value: map },
      uLight: { value: new THREE.Color(light, light * 0.98, light * 0.94) },
      uTime,
    }),
    vertexShader: CROWD_VERT,
    fragmentShader: CROWD_FRAG,
    side: THREE.DoubleSide,
    fog: true,
  });
}

// ---------------------------------------------------------------------------

export class Environment {
  constructor(circuit, o = {}) {
    this.circuit = circuit;
    this.detail = o.detail ?? 'high';
    this.group = new THREE.Group();
    this.group.name = 'Environment';
    this.rng = makeRng(hashSeed('environment'));
    this.grandstands = [];
    this.barriers = [];
    this.animated = [];
    this._time = 0;
  }

  build() {
    this._computeBounds();
    this._computeCorridor();
    this._buildBaseField();

    this.group.add(this._buildTerrain());
    this.group.add(this._buildRunOff());
    this.group.add(this._buildVerge());
    this.group.add(this._buildServiceRoad());
    this.group.add(this._buildRunOffPaint());
    this.group.add(this._buildTrackside());
    this.group.add(this._buildTyreWalls());
    this.group.add(this._buildGrandstands());
    this.group.add(this._buildCrowd());
    this.group.add(this._buildPitLane());
    this.group.add(this._buildGantries());
    this.group.add(this._buildSignage());
    this.group.add(this._buildMarshalPosts());
    this.group.add(this._buildTowers());
    this.group.add(this._buildGrassTufts());
    this.group.add(this._buildTrees());
    this.group.add(this._buildDistantBuildings());
    return this.group;
  }

  /** Crowd bob, flags and grass wind. Deterministic: driven by accumulated dt. */
  update(dt) {
    this._time += dt;
    for (const u of this.animated) u.value = this._time;
  }

  // -- orientation helpers --------------------------------------------------

  /**
   * Quaternion for a trackside object that must face the racing surface.
   * Right-handed on both sides — see the header note.
   */
  _faceTrack(sm, side, q = new THREE.Quaternion()) {
    return q.setFromRotationMatrix(_m2.makeBasis(
      _fa.copy(sm.tangent).multiplyScalar(-side),
      UP,
      _fb.copy(sm.right).multiplyScalar(-side)
    ));
  }

  /** Quaternion for an object aligned with the direction of travel. */
  _alongTrack(sm, q = new THREE.Quaternion()) {
    return q.setFromRotationMatrix(_m2.makeBasis(
      _fa.copy(sm.tangent), UP, _fb.copy(sm.right)
    ));
  }

  // -- corridor -------------------------------------------------------------

  _computeBounds() {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, sumY = 0;
    for (const s of this.circuit.samples) {
      minX = Math.min(minX, s.position.x); maxX = Math.max(maxX, s.position.x);
      minZ = Math.min(minZ, s.position.z); maxZ = Math.max(maxZ, s.position.z);
      sumY += s.position.y;
    }
    this.trackBox = { minX, maxX, minZ, maxZ };
    this.meanY = sumY / this.circuit.samples.length;
    const pad = 300;
    this.bounds = { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
    this.centre = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    this.radius = Math.hypot(maxX - minX, maxZ - minZ) * 0.5;
  }

  _ci(i, side) { return i * 2 + (side > 0 ? 1 : 0); }

  _computeCorridor() {
    const c = this.circuit;
    const n = c.samples.length;
    const hw = c.halfWidth;
    const runoff = new Float32Array(n * 2);
    const margin = new Float32Array(n * 2);
    const gravelA = new Float32Array(n * 2);
    const paintA = new Float32Array(n * 2);
    const tail = new Float32Array(n * 2);
    const carve = new Float32Array(n * 2);
    const type = new Uint8Array(n * 2);
    const skip = new Uint8Array(n * 2);

    // Corner segmentation, so a whole corner shares a gravel / tyre-wall choice.
    const cornerId = new Int32Array(n).fill(-1);
    let cid = -1, last = -999;
    for (let i = 0; i < n; i++) {
      if (Math.abs(c.samples[i].curvature) > 0.0026) {
        if (i - last > 14) cid++;
        cornerId[i] = cid; last = i;
      }
    }
    const corners = [];
    for (let k = 0; k <= cid; k++) {
      const r = makeRng(hashSeed(`corner-${k}`));
      corners.push({ gravel: r() < 0.5, blue: r() < 0.3, tyres: r() < 0.55 });
    }

    // Pit-lane window: no armco / catch fence on the inside, the pit wall does it.
    this.pitFrom = c.wrapS(-430);
    this.pitTo = c.wrapS(250);
    const inPit = (s) => (this.pitFrom < this.pitTo
      ? s >= this.pitFrom && s <= this.pitTo
      : s >= this.pitFrom || s <= this.pitTo);

    for (let i = 0; i < n; i++) {
      const sm = c.samples[i];
      const k = sm.curvature;
      const ak = Math.abs(k);
      const sev = clamp((ak - 0.0016) / 0.0095, 0, 1);
      const corner = cornerId[i] >= 0 ? corners[cornerId[i]] : null;
      const pit = inPit(sm.s);
      for (const side of [-1, 1]) {
        const ix = this._ci(i, side);
        const outside = Math.sign(k) !== side && ak > 0.0016;
        runoff[ix] = outside ? 4.2 + 21 * sev * sev : 3.4 + 2.5 * sev;
        margin[ix] = outside ? 3.0 + 5.5 * (1 - sev) : 5.0 + 3.0 * (1 - sev);
        gravelA[ix] = outside && corner && corner.gravel ? smoothstep(0.18, 0.55, sev) : 0;
        paintA[ix] = outside ? smoothstep(0.08, 0.32, sev) : 0;
        if (corner && corner.blue) paintA[ix] *= -1;   // sign selects blue paint

        if (pit && side < 0) {
          runoff[ix] = 1.8; margin[ix] = 0.6; gravelA[ix] = 0; paintA[ix] = 0;
          skip[ix] = 1;
          type[ix] = WALL;
        } else if (pit) {
          type[ix] = WALL;
        } else if (outside && sev > 0.55 && corner && corner.tyres) type[ix] = TYRES;
        else if (outside && sev > 0.42) type[ix] = TECPRO;
        else type[ix] = ARMCO;
      }
    }

    const smooth = (arr, passes) => {
      const tmp = new Float32Array(arr.length);
      for (let p = 0; p < passes; p++) {
        for (let i = 0; i < n; i++) {
          for (let s = 0; s < 2; s++) {
            const a = arr[((i - 1 + n) % n) * 2 + s], b = arr[((i + 1) % n) * 2 + s];
            tmp[i * 2 + s] = arr[i * 2 + s] * 0.5 + (a + b) * 0.25;
          }
        }
        arr.set(tmp);
      }
    };
    smooth(runoff, 22);
    smooth(margin, 22);
    smooth(gravelA, 10);
    smooth(paintA, 8);

    const barrier = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      for (const side of [-1, 1]) {
        const ix = this._ci(i, side);
        barrier[ix] = hw + 1.15 + runoff[ix] + margin[ix];
        tail[ix] = skip[ix] ? 0.5 : VERGE_TAIL;
        // The pit lane and its garages live under a flat carve.
        carve[ix] = skip[ix] ? hw + 34 : barrier[ix] + tail[ix];
      }
    }

    this.corr = { runoff, margin, barrier, tail, carve, gravel: gravelA, paint: paintA, type, skip, n };
  }

  corridorAt(s, side) {
    const ix = this._ci(this.circuit.sampleIndex(s), side);
    const c = this.corr;
    return { runoff: c.runoff[ix], margin: c.margin[ix], barrier: c.barrier[ix], tail: c.tail[ix], type: c.type[ix] };
  }

  /** Vertical drop of the run-off apron `ck` metres beyond the road verge. */
  _apron(ck) {
    return clamp(ck / 16, 0, 1) * 0.5 + clamp((ck - 16) / 28, 0, 1) * 1.15;
  }

  /**
   * Ground height at a lateral offset from a sample. Matches
   * `circuit._buildRoad` exactly out to the verge (±(hw + 1.1)) and continues
   * smoothly beyond — that is what glues run-off, grass and barriers to the road.
   */
  _edgeY(sm, lat) {
    const hw = this.circuit.halfWidth;
    const a = Math.abs(lat);
    const clamped = Math.min(a, hw + 1.1);
    const sgn = lat < 0 ? -1 : 1;
    const camber = -(clamped / hw) * 0.10 + sm.banking * sgn * clamped * 0.5;
    const verge = 0.09 * clamp((a - hw) / 1.1, 0, 1);
    return sm.position.y + camber - verge - this._apron(Math.max(0, a - (hw + 1.1)));
  }

  /** Height of the sculpted grass verge — the visible ground beside the run-off. */
  _vergeY(i, side, lat) {
    const ix = this._ci(i, side);
    const sm = this.circuit.samples[i];
    const inner = this.circuit.halfWidth + 1.15 + this.corr.runoff[ix];
    const outer = this.corr.barrier[ix] + this.corr.tail[ix];
    const t = clamp((Math.abs(lat) - inner) / Math.max(0.5, outer - inner), 0, 1);
    return this._edgeY(sm, lat) - 0.015 - VERGE_DROP * t * t * t;
  }

  // -- terrain --------------------------------------------------------------

  /**
   * Coarse (30 m) field of track-influenced elevation + distance to the track,
   * so the fine terrain grid needs only a handful of `circuit.nearest` calls.
   */
  _buildBaseField() {
    const b = this.trackBox;
    const pad = 460;
    const step = 30;
    const x0 = b.minX - pad, z0 = b.minZ - pad;
    const nx = Math.ceil((b.maxX - b.minX + pad * 2) / step) + 1;
    const nz = Math.ceil((b.maxZ - b.minZ + pad * 2) / step) + 1;
    const y = new Float32Array(nx * nz);
    const d = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const near = this.circuit.nearest(_v.set(x0 + i * step, 0, z0 + j * step));
        y[j * nx + i] = near.surfaceY;
        d[j * nx + i] = Math.abs(near.lateral);
      }
    }
    this._field = { x0, z0, step, nx, nz, y, d };
  }

  _sampleField(x, z) {
    const f = this._field;
    const fx = clamp((x - f.x0) / f.step, 0, f.nx - 1.001);
    const fz = clamp((z - f.z0) / f.step, 0, f.nz - 1.001);
    const i = Math.floor(fx), j = Math.floor(fz);
    const tx = fx - i, tz = fz - j;
    const k = j * f.nx + i;
    const y = lerp(lerp(f.y[k], f.y[k + 1], tx), lerp(f.y[k + f.nx], f.y[k + f.nx + 1], tx), tz);
    const d = lerp(lerp(f.d[k], f.d[k + 1], tx), lerp(f.d[k + f.nx], f.d[k + f.nx + 1], tx), tz);
    const ex = Math.max(f.x0 - x, 0, x - (f.x0 + (f.nx - 1) * f.step));
    const ez = Math.max(f.z0 - z, 0, z - (f.z0 + (f.nz - 1) * f.step));
    return { y, d: d + Math.hypot(ex, ez) };
  }

  /** Rolling countryside relief, growing into hills with distance. */
  _relief(x, z) {
    const far = clamp((Math.hypot(x - this.centre.x, z - this.centre.z) - this.radius * 0.85) / 950, 0, 1);
    const u1 = ((x * 0.00055 + 8) % 1 + 1) % 1, v1 = ((z * 0.00055 + 3) % 1 + 1) % 1;
    const u2 = ((x * 0.0019 + 2) % 1 + 1) % 1, v2 = ((z * 0.0019 + 5) % 1 + 1) % 1;
    const broad = fbm(u1, v1, { freq: 4, octaves: 4, seed: 555 }) - 0.5;
    const ridge = ridged(u2, v2, { freq: 5, octaves: 4, seed: 217 });
    return broad * (24 + 240 * far * far) + ridge * (7 + 60 * far * far) - far * 5;
  }

  terrainHeightAt(x, z) {
    const f = this._sampleField(x, z);
    if (f.d < 150) return this._carvedHeight(this.circuit.nearest(_v.set(x, 0, z)), x, z);
    const blend = clamp((f.d - 150) / 260, 0, 1);
    return lerp(f.y - CARVE_DEPTH, f.y + this._relief(x, z), blend * blend);
  }

  _carvedHeight(near, x, z) {
    const side = near.lateral < 0 ? -1 : 1;
    const i = this.circuit.sampleIndex(near.s);
    const outer = this.corr.carve[this._ci(i, side)];
    const a = Math.abs(near.lateral);
    const sm = this.circuit.samples[i];
    const carved = this._edgeY(sm, side * Math.min(a, outer)) - CARVE_DEPTH;
    const blend = clamp((a - outer) / 200, 0, 1);
    return lerp(carved, near.surfaceY + this._relief(x, z), blend * blend);
  }

  /** Non-uniform axis: uniform near the circuit, geometric out to the horizon. */
  _axis(minV, maxV) {
    const CORE = 13;
    const arr = [];
    for (let v = minV; v <= maxV + CORE; v += CORE) arr.push(v);
    const lo = arr[0], hi = arr[arr.length - 1];
    const left = [];
    let s = CORE, v = lo;
    while (v > lo - 6500) { s *= 1.27; v -= s; left.push(v); }
    left.reverse();
    const right = [];
    s = CORE; v = hi;
    while (v < hi + 6500) { s *= 1.27; v += s; right.push(v); }
    return left.concat(arr, right);
  }

  _buildTerrain() {
    const b = this.bounds;
    const ax = this._axis(b.minX, b.maxX);
    const az = this._axis(b.minZ, b.maxZ);
    const nx = ax.length, nz = az.length;
    const pos = new Float32Array(nx * nz * 3);
    const uv = new Float32Array(nx * nz * 2);
    const col = new Float32Array(nx * nz * 3);
    const idx = [];

    let pi = 0, ui = 0, ci = 0;
    for (let j = 0; j < nz; j++) {
      const z = az[j];
      for (let i = 0; i < nx; i++) {
        const x = ax[i];
        const f = this._sampleField(x, z);
        let y;
        if (f.d < 150) y = this._carvedHeight(this.circuit.nearest(_v.set(x, 0, z)), x, z);
        else {
          const blend = clamp((f.d - 150) / 260, 0, 1);
          y = lerp(f.y - CARVE_DEPTH, f.y + this._relief(x, z), blend * blend);
        }
        pos[pi++] = x; pos[pi++] = y; pos[pi++] = z;
        uv[ui++] = x / 3; uv[ui++] = z / 3;

        const wild = clamp((f.d - 90) / 340, 0, 1);
        const far = clamp((f.d - 750) / 2400, 0, 1);
        const patch = fbm(((x * 0.0042) % 1 + 1) % 1, ((z * 0.0042) % 1 + 1) % 1, { freq: 7, octaves: 3, seed: 91 });
        const patch2 = fbm(((x * 0.00042) % 1 + 1) % 1, ((z * 0.00042) % 1 + 1) % 1, { freq: 3, octaves: 3, seed: 33 });
        const patch3 = fbm(((x * 0.0135) % 1 + 1) % 1, ((z * 0.0135) % 1 + 1) % 1, { freq: 9, octaves: 2, seed: 77 });
        // Vertex colour now carries VALUE ONLY. Hue and saturation belong to
        // `turfGrade`; two independent tint systems fighting each other is what
        // pushed this field to a primary green in the first place.
        const shade = (0.62 + patch * 0.48) * (0.80 + patch2 * 0.42) * (0.90 + patch3 * 0.18);
        // Beyond the mown apron the sward is coarser: a shade drier and lighter.
        const v = shade * lerp(0.96, 1.12, wild);
        const warm = lerp(1.0, 1.06, wild);
        // The far field only loses contrast; the aerial-perspective pass in the
        // fog chunk owns the actual haze colour, so do not tint toward it here.
        col[ci++] = lerp(v * warm, v * 0.86 + 0.13, far);
        col[ci++] = lerp(v, v * 0.86 + 0.13, far);
        col[ci++] = lerp(v * 0.97, v * 0.86 + 0.14, far);
      }
    }
    for (let j = 0; j < nz - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, bb = a + 1, c = a + nx, d = c + 1;
        idx.push(a, c, bb, bb, c, d);
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();

    const maps = assets.get('env/grassMaps', () => setRepeat(cloneMaps(grass({ dry: 0.34 })), 1, 1));
    const mat = assets.material('env/grass', () => turfGrade(new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps),
      vertexColors: true,
      roughness: 1, metalness: 0,
      envMapIntensity: 0.5,
      dithering: true,
    }), {
      key: 'field',
      shadow: 0x323c1c, mid: 0x5b6533, dry: 0x929259,
      macroA: 0.0125, macroB: 0.0016,
    }));
    mat.normalScale.set(0.85, 0.85);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'Terrain';
    mesh.receiveShadow = true;
    return mesh;
  }

  // -- run-off --------------------------------------------------------------

  _buildRunOff() {
    const c = this.circuit;
    const n = c.samples.length;
    const hw = c.halfWidth;
    const COLS = 9;
    const pos = [], uv = [], col = [], blend = [], idx = [];
    let base = 0;

    for (const side of [-1, 1]) {
      const rows = n + 1;
      for (let r = 0; r < rows; r++) {
        const i = r % n;
        const sm = c.samples[i];
        const ix = this._ci(i, side);
        const w = this.corr.runoff[ix];
        const gAmt = this.corr.gravel[ix];
        const pAmt = this.corr.paint[ix];
        const macro = fbm(((sm.position.x * 0.006) % 1 + 1) % 1, ((sm.position.z * 0.006) % 1 + 1) % 1, { freq: 6, octaves: 3, seed: 401 });
        for (let cix = 0; cix < COLS; cix++) {
          // Columns must run in order of increasing SIGNED lateral for the
          // ground-ribbon winding rule (right x tangent = +up) to hold.
          const t = side < 0 ? 1 - cix / (COLS - 1) : cix / (COLS - 1);
          const tt = Math.pow(t, 1.35);
          const lat = side * (hw + 1.15 + tt * w);
          _v.copy(sm.position).addScaledVector(sm.right, lat);
          _v.y = this._edgeY(sm, lat);
          pos.push(_v.x, _v.y, _v.z);
          uv.push(lat / 4, (r * c.step) / 4);

          const gravelHere = gAmt * smoothstep(0.30, 0.52, tt);
          const paintHere = Math.abs(pAmt) * (1 - smoothstep(2.6, 4.4, tt * w)) * (1 - gravelHere);
          blend.push(gravelHere, paintHere, pAmt < 0 ? 1 : 0, 0);

          const dust = clamp(1 - (tt * w) / 6, 0, 1);
          const shade = (0.80 + macro * 0.30) * lerp(1.0, 1.16, dust);
          col.push(shade * 1.02, shade, shade * 0.98);
        }
      }
      for (let r = 0; r < rows - 1; r++) {
        for (let cix = 0; cix < COLS - 1; cix++) {
          const a = base + r * COLS + cix, bb = a + 1, d = a + COLS, e = d + 1;
          idx.push(a, bb, d, bb, e, d);
        }
      }
      base += rows * COLS;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('aBlend', new THREE.Float32BufferAttribute(blend, 4));
    g.setIndex(idx);
    g.computeVertexNormals();

    const asphaltMaps = assets.get('env/runoffMaps', () => setRepeat(cloneMaps(asphalt({ wear: 0.75, key: 'runoff' })), 1, 1));
    const gravelMaps = assets.get('env/gravelMaps', () => setRepeat(cloneMaps(gravel({})), 1, 1));

    const mat = assets.material('env/runoff', () => {
      const m = new THREE.MeshStandardMaterial({
        ...mapsToMaterial(asphaltMaps),
        vertexColors: true,
        roughness: 1, metalness: 0,
        envMapIntensity: 0.45,
        polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2,
        dithering: true,
      });
      const K = (4 / 1.5).toFixed(4);   // asphalt worldSize / gravel worldSize
      m.onBeforeCompile = (shader) => {
        shader.uniforms.uGravelMap = { value: gravelMaps.map };
        shader.uniforms.uGravelNrm = { value: gravelMaps.normalMap };
        // Run-off paint is a FLAT, chalky, low-key colour on a rough asphalt
        // apron — it is dust, tyre rubber and two winters of UV. 0x37a04c was a
        // display primary: ten times more green than red in linear, which is
        // why the apron read as a neon strip from a hundred metres.
        shader.uniforms.uPaintA = { value: new THREE.Color(0x4a6b40) };
        shader.uniforms.uPaintB = { value: new THREE.Color(0x2f5580) };
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nattribute vec4 aBlend;\nvarying vec4 vBlend;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvBlend = aBlend;');
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>
uniform sampler2D uGravelMap;
uniform sampler2D uGravelNrm;
uniform vec3 uPaintA;
uniform vec3 uPaintB;
varying vec4 vBlend;`)
          .replace('#include <map_fragment>', `#include <map_fragment>
{
  float gv = smoothstep( 0.22, 0.72, vBlend.x );
  vec3 gcol = texture2D( uGravelMap, vMapUv * ${K} ).rgb;
  gcol *= 0.90 + 0.34 * texture2D( uGravelMap, vMapUv * 0.29 ).g;
  diffuseColor.rgb = mix( diffuseColor.rgb, gcol, gv );
  float pv = vBlend.y * ( 1.0 - gv ) * 0.88;
  vec3 paint = mix( uPaintA, uPaintB, vBlend.z );
  float luma = dot( diffuseColor.rgb, vec3( 0.333 ) );
  // Keep the aggregate's own light/dark under the paint instead of replacing it.
  diffuseColor.rgb = mix( diffuseColor.rgb, paint * ( 0.62 + 1.9 * luma ), pv );
}`)
          .replace(
            'vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;',
            `vec3 mapN = mix( texture2D( normalMap, vNormalMapUv ).xyz,
                             texture2D( uGravelNrm, vNormalMapUv * ${K} ).xyz,
                             smoothstep( 0.22, 0.72, vBlend.x ) ) * 2.0 - 1.0;`
          );
      };
      m.customProgramCacheKey = () => 'env-runoff';
      return m;
    });

    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'RunOff';
    mesh.receiveShadow = true;
    return mesh;
  }

  /**
   * Mown grass verge from the run-off edge out past the barrier. Shares
   * `_edgeY` with its neighbours and lands 2 cm proud of the terrain grid, so
   * it can neither gap nor z-fight.
   */
  _buildVerge() {
    const c = this.circuit;
    const n = c.samples.length;
    const hw = c.halfWidth;
    const COLS = 6;
    const pos = [], uv = [], col = [], idx = [];
    let base = 0;

    for (const side of [-1, 1]) {
      const rows = n + 1;
      for (let r = 0; r < rows; r++) {
        const i = r % n;
        const sm = c.samples[i];
        const ix = this._ci(i, side);
        const inner = hw + 1.15 + this.corr.runoff[ix];
        const outer = this.corr.barrier[ix] + this.corr.tail[ix];
        // A long mowing pass down the verge — the machine turns roughly every
        // 40 m, and the reflectance flip is what a broadcast camera picks up.
        const stripe = 0.965 + 0.07 * (Math.floor(sm.s / 41) % 2);
        const macro = fbm(((sm.position.x * 0.011) % 1 + 1) % 1, ((sm.position.z * 0.011) % 1 + 1) % 1, { freq: 6, octaves: 3, seed: 211 });
        for (let cix = 0; cix < COLS; cix++) {
          const t = side < 0 ? 1 - cix / (COLS - 1) : cix / (COLS - 1);
          const lat = side * lerp(inner, outer, t);
          _v.copy(sm.position).addScaledVector(sm.right, lat);
          _v.y = this._edgeY(sm, lat) - 0.015 - VERGE_DROP * t * t * t;
          pos.push(_v.x, _v.y, _v.z);
          uv.push(lat / 3, sm.s / 3);
          // Scorched dirt where cars run wide, then mown turf, then a darker
          // unkempt band in the barrier's own shadow — the real gradient.
          const dirt = 1 - smoothstep(0.0, 0.11, t);
          const shadowed = smoothstep(0.62, 1.0, t);
          const shade = stripe * (0.80 + macro * 0.40)
            * lerp(1.06, 0.93, clamp(t * 1.4, 0, 1))
            * lerp(1.0, 0.74, shadowed);
          col.push(
            shade * lerp(1.0, 1.62, dirt),
            shade * lerp(1.0, 1.40, dirt),
            shade * lerp(1.0, 1.06, dirt)
          );
        }
      }
      for (let r = 0; r < rows - 1; r++) {
        for (let cix = 0; cix < COLS - 1; cix++) {
          const a = base + r * COLS + cix, bb = a + 1, d = a + COLS, e = d + 1;
          idx.push(a, bb, d, bb, e, d);
        }
      }
      base += rows * COLS;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();

    const maps = assets.get('env/vergeMaps', () => setRepeat(cloneMaps(grass({ dry: 0.16, key: 'verge' })), 1, 1));
    const mat = assets.material('env/verge', () => turfGrade(new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps),
      vertexColors: true,
      roughness: 1, metalness: 0,
      envMapIntensity: 0.5,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      dithering: true,
    }), {
      key: 'verge',
      // Kept turf: greener and a shade darker than the open field.
      shadow: 0x2e3a19, mid: 0x556031, dry: 0x848a52,
      // uv.x = lat / 3, so stripes here are lateral bands running ALONG the
      // track: exactly what a ride-on mower driving the verge leaves behind.
      stripeMetres: 2.6, stripeAxis: 1, stripeAmount: 0.125, uvPerMetre: 1 / 3,
      macroA: 0.021, macroB: 0.0028,
    }));
    mat.normalScale.set(1.4, 1.4);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'Verge';
    mesh.receiveShadow = true;
    return mesh;
  }

  /**
   * Circuit service road — the 4.5 m strip of tired asphalt that runs behind
   * the barrier all the way round, carrying recovery vehicles and marshals.
   *
   * It is one of the highest-value pieces of trackside detail there is: it puts
   * a hard, man-made horizontal line between the barrier and the countryside,
   * which is exactly what stops a circuit looking like a road dropped onto a
   * field. Marshal posts and TV towers stand ON it, which is where they belong.
   */
  _buildServiceRoad() {
    const c = this.circuit;
    const n = c.samples.length;
    const COLS = 3;
    const INNER = 3.2, OUTER = 7.9;
    const pos = [], uv = [], col = [], idx = [];
    let base = 0;

    for (const side of [-1, 1]) {
      // Split at skipped (pit-lane) samples so the ribbon never bridges a gap.
      const runs = [];
      let cur = null;
      for (let r = 0; r <= n; r++) {
        const i = r % n;
        if (this.corr.skip[this._ci(i, side)]) { cur = null; continue; }
        if (!cur) runs.push((cur = []));
        cur.push(i);
      }
      for (const run of runs) {
        if (run.length < 3) continue;
        const b0 = base;
        for (const i of run) {
          const sm = c.samples[i];
          const ix = this._ci(i, side);
          const macro = fbm(((sm.position.x * 0.008) % 1 + 1) % 1, ((sm.position.z * 0.008) % 1 + 1) % 1, { freq: 5, octaves: 3, seed: 617 });
          for (let cix = 0; cix < COLS; cix++) {
            const t = side < 0 ? 1 - cix / (COLS - 1) : cix / (COLS - 1);
            const lat = side * (this.corr.barrier[ix] + lerp(INNER, OUTER, t));
            _v.copy(sm.position).addScaledVector(sm.right, lat);
            _v.y = this._vergeY(i, side, lat) + 0.035;
            pos.push(_v.x, _v.y, _v.z);
            uv.push(lat / 4, sm.s / 4);
            // Grass creeps over both edges and the crown is bleached.
            const edge = 1 - Math.abs(t - 0.5) * 2;
            const sh = (0.72 + macro * 0.44) * lerp(0.82, 1.06, edge);
            col.push(sh * 1.02, sh, sh * 0.97);
          }
        }
        for (let r = 0; r < run.length - 1; r++) {
          for (let cix = 0; cix < COLS - 1; cix++) {
            const a = b0 + r * COLS + cix, bb = a + 1, d = a + COLS, e = d + 1;
            idx.push(a, bb, d, bb, e, d);
          }
        }
        base += run.length * COLS;
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();

    const maps = assets.get('env/serviceMaps', () => setRepeat(cloneMaps(asphalt({ wear: 0.95, coarse: 0.8, key: 'service' })), 1, 1));
    const mat = assets.material('env/serviceRoad', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps),
      vertexColors: true, color: 0xa8a49c,
      roughness: 1, metalness: 0, envMapIntensity: 0.4,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      dithering: true,
    }));
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'ServiceRoad';
    mesh.receiveShadow = true;
    return mesh;
  }

  /**
   * Sponsor names sprayed across the run-off apron on corner exits, plus a
   * matching kerb-side block. Painted, not decalled: the texture is chewed up
   * with an erase pass so it reads as sprayed vinyl that has had a season of
   * cars over it.
   */
  _buildRunOffPaint() {
    const c = this.circuit;
    const n = c.samples.length;
    const group = new THREE.Group();
    group.name = 'RunOffPaint';
    const hw = c.halfWidth;
    const rng = makeRng(hashSeed('runoff-paint'));

    // Corner exits with real run-off to write on.
    const spots = [];
    for (let i = 0; i < n; i += 3) {
      const k = Math.abs(c.samples[i].curvature);
      const ahead = Math.abs(c.samples[(i + 30) % n].curvature);
      if (k < 0.0032 || ahead > k * 0.75) continue;
      const side = c.samples[i].curvature > 0 ? 1 : -1;
      const ix = this._ci(i, side);
      if (this.corr.skip[ix] || this.corr.runoff[ix] < 9.5) continue;
      if (spots.length && Math.abs(i - spots[spots.length - 1].i) < 45) continue;
      spots.push({ i, side });
    }

    const byTex = new Map();
    for (const spot of spots) {
      const sp = SPONSORS[Math.floor(rng() * SPONSORS.length)];
      const key = `env/paint-${sp.n}`;
      let bucket = byTex.get(key);
      if (!bucket) byTex.set(key, (bucket = { sp, pos: [], uv: [], idx: [], base: 0 }));

      const ROWS = 10;
      const LEN = 26;                            // metres of wordmark along s
      const step = LEN / (ROWS - 1);
      const inner = hw + 4.5, outer = hw + 4.5 + 6.5;
      const b0 = bucket.base;
      for (let r = 0; r < ROWS; r++) {
        const s = c.wrapS(spot.i * c.step - LEN * 0.5 + r * step);
        const sm = c.sampleAt(s);
        const t = r / (ROWS - 1);
        for (let k = 0; k < 2; k++) {
          const lat = spot.side * (k ? outer : inner);
          _v.copy(sm.position).addScaledVector(sm.right, lat);
          _v.y = this._edgeY(sm, lat) + 0.012;
          bucket.pos.push(_v.x, _v.y, _v.z);
          // The wordmark runs ALONG the apron (u) and stands up toward the
          // racing line (v = 1 on the inner edge). u is reversed on the left so
          // that (u_dir x v_dir) keeps pointing at the sky on both sides —
          // otherwise the left-hand apron gets mirror-image lettering.
          bucket.uv.push(spot.side > 0 ? t : 1 - t, k ? 0 : 1);
        }
      }
      for (let r = 0; r < ROWS - 1; r++) {
        const a = b0 + r * 2, bb = a + 1, d = a + 2, e = d + 1;
        // Wind so the face normal is +up on BOTH sides; a downward-facing decal
        // is lit by the ground bounce and comes out black.
        if (spot.side > 0) bucket.idx.push(a, bb, d, bb, e, d);
        else bucket.idx.push(a, d, bb, bb, d, e);
      }
      bucket.base += ROWS * 2;
    }

    for (const [key, b] of byTex) {
      if (!b.idx.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
      g.setIndex(b.idx);
      g.computeVertexNormals();
      const mat = assets.material(`${key}-mat`, () => new THREE.MeshStandardMaterial({
        map: trackPaintTexture(key, b.sp),
        transparent: true, depthWrite: false, side: THREE.DoubleSide,
        roughness: 0.72, metalness: 0, envMapIntensity: 0.4, opacity: 0.86,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
      }));
      const mesh = new THREE.Mesh(g, mat);
      mesh.renderOrder = 1;
      group.add(mesh);
    }
    return group;
  }

  // -- barriers, hoardings, catch fence -------------------------------------

  _buildTrackside() {
    const c = this.circuit;
    const n = c.samples.length;
    const group = new THREE.Group();
    group.name = 'Trackside';

    // Armco: three W-beam rails on a corrugated cross-section.
    const armco = [];
    for (let k = 0; k < 3; k++) {
      const b0 = 0.30 + k * 0.29;
      armco.push([0.11, b0 - 0.02], [0.02, b0 + 0.03], [0.05, b0 + 0.12], [0.02, b0 + 0.21], [0.11, b0 + 0.26]);
    }
    armco.push([0.11, 1.19]);
    // Concrete wall resampled to the same column count so the two can blend.
    const wallSrc = [[0.18, 0.0], [0.11, 0.30], [0.03, 0.74], [0.0, 1.04], [0.0, 1.14], [0.22, 1.16]];
    const wall = [];
    for (let k = 0; k < armco.length; k++) {
      const f = (k / (armco.length - 1)) * (wallSrc.length - 1);
      const a = wallSrc[Math.floor(f)], b = wallSrc[Math.min(wallSrc.length - 1, Math.ceil(f))];
      const t = f - Math.floor(f);
      wall.push([lerp(a[0], b[0], t), lerp(a[1], b[1], t)]);
    }

    const railMaps = assets.get('env/railMaps', () => setRepeat(cloneMaps(brushedMetal({ roughBase: 0.45 })), 1, 1));
    const railMat = assets.material('env/armco', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(railMaps),
      vertexColors: true,
      // Galvanised W-beam, not chrome: it must not be the brightest thing in
      // the frame or the eye reads a white fence rather than a steel barrier.
      color: 0xb8bdc2, roughness: 1, metalness: 1, envMapIntensity: 0.85,
    }));
    // ADVERTISING BAND. HOARD_H metres tall, panels of HOARD_H * 4 metres, so
    // the 4:1 texture panels land unstretched. `1 / HOARD_REPEAT` is the only u
    // scale allowed to touch this texture.
    const hoardMat = assets.material('env/hoardingMat', () => new THREE.MeshStandardMaterial({
      map: boardTexture('env/boardTrack', { panels: HOARD_PANELS, aspect: 4, seed: 7, height: 160 }),
      roughness: 0.52, metalness: 0.02, envMapIntensity: 0.85,
      side: THREE.FrontSide,
    }));
    const fenceTex = fenceTexture();
    // The fence has to be BLENDED, not alpha-tested, and this is worth being
    // precise about. The mesh's coverage is ~22 %, so every mip below the top
    // one averages to alpha ≈ 0.22: an alphaTest above that erases the fence
    // entirely past ~15 m, and an alphaTest below it turns those same mips into
    // a SOLID grey wall. Neither is a fence. Blending is the only mapping that
    // is right at both ends — 22 % coverage near, a 22 % grey veil far, which
    // is exactly what a debris fence does in a photograph.
    //
    // What was actually wrong before was the texture, not the blend: 4.4 px
    // wire on a 32 px cell in a near-white tint, i.e. a quarter of the screen
    // covered in the brightest value in the frame.
    const fenceMat = assets.material('env/fenceMat', () => new THREE.MeshStandardMaterial({
      // NO alphaMap. `alphaMap` samples the GREEN channel, and this texture's
      // green channel is the wire's *colour* (~0.2 after sRGB decode), so
      // pairing it with `map` multiplied the wire's own alpha by 0.2 and left
      // the whole fence at a fifth of the opacity it was authored for. `map`
      // already carries a correct alpha channel; that is the whole of it.
      map: fenceTex, alphaTest: 0.012,
      transparent: true, depthWrite: false, opacity: 1.0,
      side: THREE.DoubleSide, roughness: 0.66, metalness: 0.35,
      color: 0x6e747a, envMapIntensity: 0.34,
    }));

    const per = Math.ceil(n / CHUNKS);
    const posts = [], tec = [];

    for (let ch = 0; ch < CHUNKS; ch++) {
      const i0 = ch * per;
      const i1 = Math.min(n, i0 + per);
      const rail = { pos: [], uv: [], col: [], idx: [], base: 0 };
      const ad = { pos: [], uv: [], idx: [], base: 0 };
      const fen = { pos: [], uv: [], idx: [], base: 0 };

      for (const side of [-1, 1]) {
        // Gather the rows for this arc, split into runs of non-skipped samples.
        const runs = [];
        let cur = null;
        let arc = 0;
        for (let i = i0; i <= i1; i++) {
          const idx = i % n;
          const ix = this._ci(idx, side);
          const sm = c.samples[idx];
          if (this.corr.skip[ix]) { cur = null; arc += c.step; continue; }
          const lat = side * this.corr.barrier[ix];
          _v.copy(sm.position).addScaledVector(sm.right, lat);
          _v.y = this._vergeY(idx, side, lat);
          // `s` is the arc within this chunk (fine for a tiling metal rail);
          // `sa` is the ABSOLUTE arc, which is what the advertising band needs
          // so its panel grid stays continuous across a chunk boundary.
          const row = { p: _v.clone(), t: sm.tangent, r: sm.right, s: arc, sa: idx * c.step, type: this.corr.type[ix], i: idx };
          if (!cur) runs.push((cur = []));
          cur.push(row);
          arc += c.step;
        }

        const emit = (target, rows, colsFor, withColour) => {
          if (rows.length < 2) return;
          const b0 = target.base;
          const nc = colsFor(rows[0]).length;
          for (const row of rows) {
            const cols = colsFor(row);
            const outward = _v2.copy(row.r).multiplyScalar(side);
            for (let k = 0; k < nc; k++) {
              const [o, h, u, vv, abs] = cols[k];
              _v.copy(row.p).addScaledVector(outward, o);
              _v.y = row.p.y + h;
              target.pos.push(_v.x, _v.y, _v.z);
              target.uv.push((abs ? row.sa : row.s) * u, vv);
              if (withColour) {
                const tone = (row.type === WALL ? 1.24 : 1.0) * (0.80 + 0.32 * (1 - o / 0.11));
                target.col.push(tone, tone, tone * 1.01);
              }
            }
          }
          for (let r = 0; r < rows.length - 1; r++) {
            for (let k = 0; k < nc - 1; k++) {
              const a = b0 + r * nc + k, bb = a + 1, d = a + nc, e = d + 1;
              // Columns rise (+up), rows advance (+tangent): up x tangent = -right,
              // so this winding faces -right; flip it on the left-hand side.
              if (side > 0) target.idx.push(a, bb, d, bb, e, d);
              else target.idx.push(a, d, bb, bb, d, e);
            }
          }
          target.base += rows.length * nc;
        };

        for (const rows of runs) {
          emit(rail, rows, (row) => {
            const src = row.type === WALL ? wall : armco;
            return src.map((p) => [p[0], p[1], 1.6, p[1] * 3.2]);
          }, true);
          // Sponsor hoarding standing on the barrier.
          //
          // U DIRECTION. A board is read by someone standing on the racing
          // surface looking straight at it. For the RIGHT-hand barrier that
          // viewer faces +right, and their screen-right is
          // `cross(right, up) = -tangent` — so the wordmark has to advance
          // along -tangent, i.e. u must DECREASE with s. The left-hand barrier
          // is the mirror case and takes +u. Winding/FrontSide only decides
          // which face is drawn; it cannot fix a reversed u.
          const uAd = (side > 0 ? -1 : 1) / HOARD_REPEAT;
          emit(ad, rows, () => [
            [-0.03, 1.16, uAd, 0, true],
            [0.05, 1.16 + HOARD_H, uAd, 1, true],
          ], false);
          // Catch fence: vertical panel then a raked head leaning over the
          // track. It starts at the top of the advertising band.
          const uF = 1 / FENCE_TILE;
          const y0 = 1.16 + HOARD_H;
          emit(fen, rows, () => [
            [0.09, y0, uF, y0 / FENCE_TILE],
            [0.09, 4.62, uF, 4.62 / FENCE_TILE],
            [-0.62, 5.92, uF, 6.30 / FENCE_TILE],
          ], false);

          for (const row of rows) {
            const sArc = row.i * c.step;
            if (sArc % FENCE_POST_SPACING < c.step) posts.push({ p: row.p, sm: c.samples[row.i], side });
            if (row.type === TECPRO && sArc % 1.04 < c.step) {
              tec.push({ p: row.p, sm: c.samples[row.i], side, k: row.i });
            }
          }
        }
      }

      const mk = (t, mat, colour, name, shadow) => {
        if (!t.idx.length) return;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(t.pos, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(t.uv, 2));
        if (colour) g.setAttribute('color', new THREE.Float32BufferAttribute(t.col, 3));
        g.setIndex(t.idx);
        g.computeVertexNormals();
        const mesh = new THREE.Mesh(g, mat);
        mesh.name = name;
        mesh.castShadow = shadow;
        mesh.receiveShadow = shadow;
        group.add(mesh);
        if (colour) this.barriers.push(mesh);
      };
      mk(rail, railMat, true, 'Barrier', true);
      mk(ad, hoardMat, false, 'Hoarding', true);
      mk(fen, fenceMat, false, 'CatchFence', false);
    }

    group.add(this._fencePosts(posts));
    group.add(this._tecpro(tec));
    return group;
  }

  /**
   * Debris-fence line posts.
   *
   * A real one is a 90 mm galvanised RHS on a 12 m pitch with a cranked head —
   * dark, slim and sparse. The previous version was a 140 mm post every 3.9 m
   * with a near-white raking strut, i.e. three times the count at twice the
   * width in the brightest tone in the frame: a picket fence.
   */
  _fencePosts(list) {
    const geo = assets.geometry('env/fencepost', () => new Kit(0.6)
      .box(0.09, 4.62, 0.075, { y: 2.31 })                              // mast
      .box(0.075, 1.42, 0.065, { y: 5.28, z: -0.30, rx: -0.46 })        // cranked head
      .box(0.20, 0.06, 0.09, { y: 4.58, colour: 0xb4b8bc })             // head bracket
      .box(0.26, 0.16, 0.26, { y: 0.08, colour: 0x9a9d9f })             // base plate
      .box(0.055, 0.62, 0.055, { y: 1.44, z: 0.30, rx: 0.72 })          // rear stay
      .box(0.045, 0.045, 0.30, { y: 2.60, z: 0.14 })                    // rail cleats
      .box(0.045, 0.045, 0.30, { y: 4.10, z: 0.14 })
      .build());
    const mat = assets.material('env/fencepost', () => new THREE.MeshStandardMaterial({
      color: 0x5c6268, vertexColors: true, roughness: 0.66, metalness: 0.75, envMapIntensity: 0.55,
    }));
    const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length));
    inst.castShadow = true; inst.receiveShadow = true;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      this._faceTrack(o.sm, o.side, _q);
      _m.compose(o.p, _q, _one);
      inst.setMatrixAt(i, _m);
    }
    inst.count = list.length;
    inst.instanceMatrix.needsUpdate = true;
    inst.name = 'FencePosts';
    return inst;
  }

  _tecpro(list) {
    const geo = assets.geometry('env/tecpro', () => new Kit(0.5)
      .cyl(0.30, 1.02, 10, { y: 0.32, rz: Math.PI / 2 })
      .cyl(0.30, 1.02, 10, { y: 0.88, rz: Math.PI / 2 })
      .box(1.04, 0.10, 0.70, { y: 1.19, colour: 0xf4f4f4 })
      .box(1.04, 0.13, 0.66, { y: 0.60, colour: 0xf4f4f4 })
      .build());
    const mat = assets.material('env/tecproMat', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.55, metalness: 0.0, envMapIntensity: 0.85,
    }));
    const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length));
    inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, list.length) * 3), 3);
    inst.castShadow = true; inst.receiveShadow = true;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      this._faceTrack(o.sm, o.side, _q);
      _v.copy(o.p).addScaledVector(o.sm.right, -o.side * 0.44);
      _m.compose(_v, _q, _one);
      inst.setMatrixAt(i, _m);
      _col.setHex(Math.floor(o.k / 6) % 2 ? 0xd8262c : 0x1740c8);
      inst.setColorAt(i, _col);
    }
    inst.count = list.length;
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    inst.name = 'TecPro';
    this.barriers.push(inst);
    return inst;
  }

  _buildTyreWalls() {
    const c = this.circuit;
    const n = c.samples.length;
    const group = new THREE.Group();
    group.name = 'TyreWalls';

    const geo = assets.geometry('env/tyrestack', () => {
      const k = new Kit(1.2);
      for (let i = 0; i < 4; i++) k.cyl(0.36, 0.24, 12, { y: 0.13 + i * 0.25, colour: i % 2 ? 0x2c2c2e : 0x232326 });
      return k.build();
    });
    const mat = assets.material('env/tyrewall', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.93, metalness: 0.0, envMapIntensity: 0.55,
    }));
    const beltGeo = assets.geometry('env/tyrebelt', () => new Kit(0.5)
      .box(0.84, 1.10, 0.06, { y: 0.56, z: -0.40, colour: 0xf2f3f0 }).build());
    const beltMat = assets.material('env/tyrebeltMat', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.7, metalness: 0.0, envMapIntensity: 0.8,
    }));

    const stacks = [], belts = [];
    for (const side of [-1, 1]) {
      for (let i = 0; i < n; i++) {
        const ix = this._ci(i, side);
        if (this.corr.type[ix] !== TYRES) continue;
        if ((i * c.step) % 0.82 >= c.step) continue;
        const sm = c.samples[i];
        const lat = side * this.corr.barrier[ix];
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.y = this._vergeY(i, side, lat);
        const p = _v.clone();
        this._faceTrack(sm, side, _q);
        for (let row = 0; row < 2; row++) {
          _v.copy(p).addScaledVector(sm.right, -side * (0.44 + row * 0.74));
          _m.compose(_v, _q, _one);
          stacks.push(_m.clone());
        }
        _v.copy(p).addScaledVector(sm.right, -side * 0.44);
        _m.compose(_v, _q, _one);
        belts.push(_m.clone());
      }
    }

    if (stacks.length) {
      const inst = new THREE.InstancedMesh(geo, mat, stacks.length);
      inst.castShadow = inst.receiveShadow = true;
      stacks.forEach((m, i) => inst.setMatrixAt(i, m));
      inst.instanceMatrix.needsUpdate = true;
      group.add(inst);
      this.barriers.push(inst);
    }
    if (belts.length) {
      const inst = new THREE.InstancedMesh(beltGeo, beltMat, belts.length);
      inst.castShadow = inst.receiveShadow = true;
      belts.forEach((m, i) => inst.setMatrixAt(i, m));
      inst.instanceMatrix.needsUpdate = true;
      group.add(inst);
    }
    return group;
  }

  // -- grandstands and crowd ------------------------------------------------

  _standModuleGeometry() {
    return assets.geometry('env/standModule', () => {
      const k = new Kit(0.45);
      const W = 30, ROWS = 20, RISE = 0.48, TREAD = 0.92;
      const H = ROWS * RISE, D = ROWS * TREAD;
      k.box(W, 2.2, 0.7, { y: 1.1, colour: 0xc9cdd2 });
      for (let r = 0; r < ROWS; r++) {
        k.box(W, RISE + 0.18, TREAD, { y: 2.2 + r * RISE - 0.09, z: -0.65 - r * TREAD, colour: 0xbfc4c9 });
        const band = Math.floor(r / 4) % 2;
        k.box(W - 0.8, 0.44, 0.40, {
          y: 2.2 + r * RISE + 0.32, z: -0.65 - r * TREAD - 0.22,
          colour: band ? 0x2f548f : 0x203a6a,
        });
      }
      for (const ax of [-W / 2 + 5.5, 0, W / 2 - 5.5]) {
        k.box(1.4, 0.12, D + 0.6, {
          x: ax, y: 2.35 + H * 0.5, z: -0.65 - D * 0.5,
          rx: -Math.atan2(RISE, TREAD), colour: 0xd9dce0,
        });
      }
      k.box(W, H * 0.5, 0.8, { y: 2.2 + H + H * 0.25, z: -0.65 - D - 0.4, colour: 0xb6bbc0 });
      const roofY = 2.2 + H + H * 0.5 + 1.4;
      k.box(W, 0.45, D + 3.6, { y: roofY, z: -0.65 - D * 0.5 - 1.1, colour: 0x9aa0a6 });
      k.box(W, 1.6, 0.5, { y: roofY + 0.95, z: 1.1, colour: 0x8f959b });
      for (let i = -3; i <= 3; i++) {
        k.box(0.24, 0.95, D + 3.6, { x: i * (W / 7), y: roofY + 0.6, z: -0.65 - D * 0.5 - 1.1, colour: 0x8a9096 });
      }
      for (const cx of [-W / 2 + 1.5, 0, W / 2 - 1.5]) {
        k.box(0.55, roofY, 0.55, { x: cx, y: roofY / 2, z: 1.0, colour: 0xaeb4ba });
        k.box(0.32, 3.8, 0.32, { x: cx, y: roofY - 1.7, z: 0.1, rx: 0.72, colour: 0xaeb4ba });
        k.box(0.55, 2.2 + H + H * 0.5, 0.55, { x: cx, y: (2.2 + H + H * 0.5) / 2, z: -0.65 - D - 0.7, colour: 0xaeb4ba });
      }
      return k.build();
    });
  }

  _standPlacements() {
    const c = this.circuit;
    const spots = [
      { f: 0.955, mods: 6 }, { f: 0.045, mods: 5 },
      { f: 0.155, mods: 4 }, { f: 0.335, mods: 3 },
      { f: 0.505, mods: 4 }, { f: 0.665, mods: 3 }, { f: 0.845, mods: 4 },
    ];
    const out = [];
    for (const spot of spots) {
      const s0 = spot.f * c.length;
      const sm0 = c.sampleAt(s0);
      const side = Math.abs(sm0.curvature) > 0.001 ? -Math.sign(sm0.curvature) : 1;
      for (let m = 0; m < spot.mods; m++) {
        const s = c.wrapS(s0 + (m - (spot.mods - 1) / 2) * 30.4);
        const i = c.sampleIndex(s);
        const sm = c.samples[i];
        const dist = this.corr.barrier[this._ci(i, side)] + 9.0;
        _v.copy(sm.position).addScaledVector(sm.right, side * dist);
        _v.y = this._vergeY(i, side, side * dist);
        out.push({ p: _v.clone(), sm, side, s });
      }
    }
    return out;
  }

  _buildGrandstands() {
    const group = new THREE.Group();
    group.name = 'Grandstands';
    const geo = this._standModuleGeometry();
    const concreteMaps = assets.get('env/concreteMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.55 })), 1, 1));
    const mat = assets.material('env/stand', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(concreteMaps),
      vertexColors: true,
      color: 0xffffff, roughness: 1, metalness: 0, envMapIntensity: 0.75,
    }));

    this._stands = this._standPlacements();
    for (const st of this._stands) {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(st.p);
      this._faceTrack(st.sm, st.side, mesh.quaternion);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      this.grandstands.push(mesh);
    }

    const ROWS = 20, RISE = 0.48;
    const roofY = 2.2 + ROWS * RISE * 1.5 + 1.4 + 0.95;
    // 30 m of fascia = 5 panels of 6.0 m on a 1.6 m board -> panel aspect 3.75.
    const bannerGeo = new THREE.PlaneGeometry(30, 1.6);
    const bannerMat = assets.material('env/standBanner', () => new THREE.MeshStandardMaterial({
      map: boardTexture('env/boardStand', { panels: 5, aspect: 3.75, seed: 19, height: 160 }),
      roughness: 0.55, metalness: 0.02,
      side: THREE.FrontSide, envMapIntensity: 0.85,
    }));
    const banners = new THREE.InstancedMesh(bannerGeo, bannerMat, this._stands.length);
    this._stands.forEach((st, i) => {
      this._faceTrack(st.sm, st.side, _q);
      _v.copy(st.p).addScaledVector(UP, roofY).addScaledVector(st.sm.right, -st.side * 1.4);
      _m.compose(_v, _q, _one);
      banners.setMatrixAt(i, _m);
    });
    banners.instanceMatrix.needsUpdate = true;
    group.add(banners);
    return group;
  }

  _buildCrowd() {
    const group = new THREE.Group();
    group.name = 'Crowd';
    const c = this.circuit;
    const rng = this.rng;
    const ROWS = 20, RISE = 0.48, TREAD = 0.92;
    const perRow = this.detail === 'low' ? 24 : 38;
    const seats = [];

    for (const st of this._stands) {
      const q = this._faceTrack(st.sm, st.side, new THREE.Quaternion());
      const basis = new THREE.Matrix4().makeRotationFromQuaternion(q);
      for (let r = 0; r < ROWS; r++) {
        for (let k = 0; k < perRow; k++) {
          if (rng() < 0.09 + 0.18 * (r / ROWS)) continue;
          const local = new THREE.Vector3(
            (k - (perRow - 1) / 2) * (29 / perRow) + (rng() - 0.5) * 0.22,
            2.2 + r * RISE + 0.74,
            -0.65 - r * TREAD - 0.14 + (rng() - 0.5) * 0.10
          );
          local.applyMatrix4(basis).add(st.p);
          seats.push({ p: local, q, flag: rng() < 0.03 });
        }
      }
    }

    // Standing crowd on the grass banking behind a few corners.
    for (const f of [0.24, 0.44, 0.60, 0.78]) {
      const s0 = f * c.length;
      for (let k = 0; k < 800; k++) {
        const s = c.wrapS(s0 + (rng() - 0.5) * 200);
        const i = c.sampleIndex(s);
        const sm = c.samples[i];
        const side = Math.abs(sm.curvature) > 0.001 ? -Math.sign(sm.curvature) : 1;
        if (this.corr.skip[this._ci(i, side)]) continue;
        const lat = side * (this.corr.barrier[this._ci(i, side)] + 2.5 + rng() * 12);
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.addScaledVector(sm.tangent, (rng() - 0.5) * c.step);
        _v.y = this._vergeY(i, side, lat) + 0.02;
        seats.push({ p: _v.clone(), q: this._faceTrack(sm, side, new THREE.Quaternion()), flag: rng() < 0.05, scale: 1.55 });
      }
    }

    if (seats.length) {
      const geo = new THREE.PlaneGeometry(0.66, 1.02);
      geo.translate(0, 0.51, 0);
      const cells = new Float32Array(seats.length * 2);
      const tints = new Float32Array(seats.length * 3);
      const phase = new Float32Array(seats.length);
      const uTime = { value: 0 };
      this.animated.push(uTime);
      const inst = new THREE.InstancedMesh(geo, spriteMaterial(crowdSprite({}), uTime, 1.22), seats.length);
      for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        const sc = s.scale ?? 1;
        _m.compose(s.p, s.q, _v.set(sc, sc, sc));
        inst.setMatrixAt(i, _m);
        const cell = Math.floor(rng() * CROWD_COLS * CROWD_ROWS);
        cells[i * 2] = (cell % CROWD_COLS) / CROWD_COLS;
        cells[i * 2 + 1] = Math.floor(cell / CROWD_COLS) / CROWD_ROWS;
        _col.setHSL(rng(), 0.35 + rng() * 0.5, 0.42 + rng() * 0.32);
        tints[i * 3] = _col.r; tints[i * 3 + 1] = _col.g; tints[i * 3 + 2] = _col.b;
        phase[i] = rng();
      }
      geo.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 2));
      geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
      geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 1));
      inst.instanceMatrix.needsUpdate = true;
      inst.frustumCulled = false;
      inst.name = 'Spectators';
      this.crowd = inst;
      group.add(inst);
    }

    const flagged = seats.filter((s) => s.flag);
    if (flagged.length) group.add(this._flagField(flagged, 0.62, 0.40, 0.31, 1.52, 4));
    return group;
  }

  /** Instanced waving flags (crowd + marshal posts share the shader). */
  _flagField(list, w, h, ox, oy, cells, oz = 0) {
    const g = new THREE.PlaneGeometry(w, h, 5, 1);
    g.translate(ox + w / 2, oy, oz);
    const phase = new Float32Array(list.length);
    const cell = new Float32Array(list.length);
    const uTime = { value: 0 };
    this.animated.push(uTime);
    const mat = new THREE.ShaderMaterial({
      uniforms: Object.assign({}, THREE.UniformsLib.fog, {
        uMap: { value: flagTexture() },
        uLight: { value: new THREE.Color(1.2, 1.18, 1.12) },
        uTime,
      }),
      vertexShader: FLAG_VERT,
      fragmentShader: FLAG_FRAG,
      side: THREE.DoubleSide,
      fog: true,
    });
    const inst = new THREE.InstancedMesh(g, mat, list.length);
    for (let i = 0; i < list.length; i++) {
      _m.compose(list[i].p, list[i].q, _one);
      inst.setMatrixAt(i, _m);
      phase[i] = this.rng();
      cell[i] = list[i].cell ?? Math.floor(this.rng() * cells);
    }
    g.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 1));
    g.setAttribute('aCell', new THREE.InstancedBufferAttribute(cell, 1));
    inst.instanceMatrix.needsUpdate = true;
    inst.frustumCulled = false;
    return inst;
  }

  /** Small standing group of instanced sprites (pit crew, marshals). */
  _spriteCrowd(list, scale, name) {
    if (!list.length) return new THREE.Group();
    const geo = new THREE.PlaneGeometry(0.66, 1.02);
    geo.translate(0, 0.51, 0);
    const cells = new Float32Array(list.length * 2);
    const tints = new Float32Array(list.length * 3);
    const phase = new Float32Array(list.length);
    const uTime = { value: 0 };
    this.animated.push(uTime);
    const inst = new THREE.InstancedMesh(geo, spriteMaterial(crowdSprite({}), uTime, 1.14), list.length);
    for (let i = 0; i < list.length; i++) {
      _m.compose(list[i].p, list[i].q, _v.set(scale, scale, scale));
      inst.setMatrixAt(i, _m);
      const cell = Math.floor(this.rng() * CROWD_COLS * CROWD_ROWS);
      cells[i * 2] = (cell % CROWD_COLS) / CROWD_COLS;
      cells[i * 2 + 1] = Math.floor(cell / CROWD_COLS) / CROWD_ROWS;
      _col.setHSL(this.rng(), 0.5, 0.32);
      tints[i * 3] = _col.r; tints[i * 3 + 1] = _col.g; tints[i * 3 + 2] = _col.b;
      phase[i] = this.rng();
    }
    geo.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 2));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 1));
    inst.instanceMatrix.needsUpdate = true;
    inst.name = name;
    return inst;
  }

  // -- pit lane -------------------------------------------------------------

  _buildPitLane() {
    const c = this.circuit;
    const group = new THREE.Group();
    group.name = 'PitLane';
    const hw = c.halfWidth;

    const sStart = c.wrapS(-420);
    const laneLength = 640;
    const steps = Math.ceil(laneLength / 5);
    const inner = -(hw + 3.4), outer = -(hw + 21.0);
    // Flat pit apron: pinned to the road edge height, with a gentle crossfall.
    const pitY = (sm, lat) => this._edgeY(sm, -(hw + 2.4)) + 0.03 - 0.012 * (Math.abs(lat) - (hw + 3.4));

    const cols = [outer, outer + 6, inner - 5.5, inner];
    const pos = [], uv = [], col = [], idx = [];
    for (let i = 0; i <= steps; i++) {
      const s = sStart + (i / steps) * laneLength;
      const sm = c.sampleAt(s);
      for (let k = 0; k < cols.length; k++) {
        const lat = cols[k];
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.y = pitY(sm, lat);
        pos.push(_v.x, _v.y, _v.z);
        uv.push(lat / 4, (i / steps) * laneLength / 4);
        const apron = k <= 1 ? 1.16 : 0.94;
        col.push(apron, apron, apron * 1.01);
      }
    }
    for (let i = 0; i < steps; i++) {
      for (let k = 0; k < cols.length - 1; k++) {
        const a = i * cols.length + k, bb = a + 1, d = a + cols.length, e = d + 1;
        idx.push(a, bb, d, bb, e, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();

    const maps = assets.get('env/pitMaps', () => setRepeat(cloneMaps(asphalt({ wear: 0.2, key: 'pit' })), 1, 1));
    const laneMat = assets.material('env/pitlane', () => breakTiling(new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps), vertexColors: true, color: 0xb0b4b8,
      roughness: 1, metalness: 0, envMapIntensity: 0.5,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }), 0.31, 0.06, 0.3));
    const lane = new THREE.Mesh(g, laneMat);
    lane.name = 'PitSurface';
    lane.receiveShadow = true;
    group.add(lane);

    const nBoxes = 10;
    // The garage row straddles the start/finish line, so it is in shot from the
    // grid and from the pit straight.
    const boxS = (i) => sStart + 296 + i * 17;

    // Lane markings: the white pit-lane boundary and the fast-lane line.
    {
      const lineMat = assets.material('env/pitline', () => new THREE.MeshStandardMaterial({
        color: 0xeeeee8, roughness: 0.6, metalness: 0,
        polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
      }));
      const lp = [], li = [];
      let lb = 0;
      for (const lat0 of [inner - 0.35, inner - 9.0]) {
        for (let i = 0; i <= steps; i++) {
          const s = sStart + (i / steps) * laneLength;
          const sm = c.sampleAt(s);
          for (const lat of [lat0 - 0.12, lat0 + 0.12]) {
            _v.copy(sm.position).addScaledVector(sm.right, lat);
            _v.y = pitY(sm, lat) + 0.012;
            lp.push(_v.x, _v.y, _v.z);
          }
        }
        for (let i = 0; i < steps; i++) {
          const a = lb + i * 2, bb = a + 1, d = a + 2, e = a + 3;
          li.push(a, bb, d, bb, e, d);
        }
        lb += (steps + 1) * 2;
      }
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
      lg.setIndex(li);
      lg.computeVertexNormals();
      group.add(new THREE.Mesh(lg, lineMat));
    }

    // Painted pit boxes.
    const boxMat = assets.material('env/pitbox', () => new THREE.MeshStandardMaterial({
      color: 0xecece6, roughness: 0.68, metalness: 0, transparent: true, opacity: 0.88,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    }));
    const boxGeo = new THREE.PlaneGeometry(3.6, 7.4);
    const boxes = new THREE.InstancedMesh(boxGeo, boxMat, nBoxes);
    const flat = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
    for (let i = 0; i < nBoxes; i++) {
      const sm = c.sampleAt(boxS(i));
      const lat = inner - 4.8;
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = pitY(sm, lat) + 0.02;
      this._alongTrack(sm, _q);
      _m.compose(_v, _q, _one).multiply(flat);
      boxes.setMatrixAt(i, _m);
    }
    boxes.instanceMatrix.needsUpdate = true;
    group.add(boxes);

    // Garages.
    const garageGeo = assets.geometry('env/garage', () => {
      const k = new Kit(0.4);
      const W = 16.4;
      k.box(W, 7.2, 14.0, { y: 3.6, z: -7.5, colour: 0xe6eaee });
      // Lit garage interior behind the opening, then the door reveal.
      k.box(W - 3.2, 4.6, 0.3, { y: 2.45, z: -2.4, colour: 0xa9b0b7 });
      k.box(0.5, 4.6, 2.4, { x: -(W - 3.2) / 2, y: 2.45, z: -1.3, colour: 0x8c939a });
      k.box(0.5, 4.6, 2.4, { x: (W - 3.2) / 2, y: 2.45, z: -1.3, colour: 0x8c939a });
      k.box(W - 3.2, 0.4, 2.4, { y: 4.72, z: -1.3, colour: 0x767d84 });
      k.box(W - 3.2, 0.6, 0.55, { y: 5.05, z: -0.26, colour: 0x2a2f35 });
      k.box(W, 0.55, 0.4, { y: 5.5, z: -0.22, colour: 0xf6f8fa });
      k.box(W + 0.5, 0.32, 5.0, { y: 7.1, z: 2.3, colour: 0xd6dbe0 });
      for (const x of [-W / 2 + 0.7, W / 2 - 0.7]) k.box(0.3, 7.1, 0.3, { x, y: 3.55, z: 4.6, colour: 0xd6dbe0 });
      k.box(W, 0.4, 6.5, { y: 7.45, z: -3.6, colour: 0xdde1e5 });
      k.box(W, 1.05, 0.2, { y: 8.0, z: -0.42, colour: 0xbcc2c8 });
      return k.build();
    });
    const concreteMaps = assets.get('env/concreteMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.55 })), 1, 1));
    const garageMat = assets.material('env/garage', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(concreteMaps),
      vertexColors: true, color: 0xffffff, roughness: 0.74, metalness: 0.04, envMapIntensity: 0.95,
    }));
    const garages = new THREE.InstancedMesh(garageGeo, garageMat, nBoxes);
    garages.castShadow = garages.receiveShadow = true;
    // The team colour is a separate fascia band; tinting the whole instance
    // would dye the concrete as well.
    const bandGeo = new THREE.PlaneGeometry(16.4, 1.5);
    const bandMat = assets.material('env/garageBand', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, roughness: 0.4, metalness: 0.05, envMapIntensity: 1.0, side: THREE.DoubleSide,
    }));
    const bands = new THREE.InstancedMesh(bandGeo, bandMat, nBoxes);
    bands.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(nBoxes * 3), 3);
    const teamHue = [0.02, 0.58, 0.13, 0.33, 0.95, 0.08, 0.52, 0.75, 0.45, 0.62];
    for (let i = 0; i < nBoxes; i++) {
      const sm = c.sampleAt(boxS(i));
      const lat = outer - 0.6;
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = pitY(sm, lat);
      this._alongTrack(sm, _q);
      _m.compose(_v, _q, _one);
      garages.setMatrixAt(i, _m);
      _v2.copy(_v).addScaledVector(sm.right, 0.02).addScaledVector(UP, 6.25);
      _m.compose(_v2, _q, _one);
      bands.setMatrixAt(i, _m);
      _col.setHSL(teamHue[i], 0.68, 0.48);
      bands.setColorAt(i, _col);
    }
    garages.instanceMatrix.needsUpdate = true;
    bands.instanceMatrix.needsUpdate = true;
    if (bands.instanceColor) bands.instanceColor.needsUpdate = true;
    group.add(garages, bands);

    // Pit wall + its hoarding facing the track.
    const wallGeo = assets.geometry('env/pitwall', () => new Kit(0.5)
      .box(6.1, 1.06, 0.44, { y: 0.53, colour: 0xe4e7ea })
      .box(6.1, 0.13, 0.54, { y: 1.11, colour: 0xbfc4c9 })
      .build());
    const wallMat = assets.material('env/pitwall', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(concreteMaps),
      vertexColors: true, color: 0xffffff, roughness: 0.8, metalness: 0, envMapIntensity: 0.8,
    }));
    const wallCount = Math.floor(laneLength / 6.1);
    const wall = new THREE.InstancedMesh(wallGeo, wallMat, wallCount);
    // The pit-wall boards are one merged strip rather than an instanced quad:
    // an instanced quad can only ever show the WHOLE texture, so every segment
    // wore all eight sponsors squeezed into 6.1 m. Merged, each 6.1 m segment
    // gets its own panel of the 6.42:1 atlas at exactly 1:1 scale.
    const PW_PANELS = 8;
    const pwAdMat = assets.material('env/pitwallAd', () => new THREE.MeshStandardMaterial({
      map: boardTexture('env/boardPitwall', { panels: PW_PANELS, aspect: 6.1 / 0.95, seed: 41, height: 160 }),
      roughness: 0.52, metalness: 0.02,
      side: THREE.FrontSide, envMapIntensity: 0.85,
    }));
    const apos = [], auv = [], aidx = [];
    wall.castShadow = wall.receiveShadow = true;
    for (let i = 0; i < wallCount; i++) {
      const sm = c.sampleAt(sStart + i * 6.1);
      const lat = -(hw + 1.6);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this._edgeY(sm, lat);
      this._alongTrack(sm, _q);
      _m.compose(_v, _q, _one);
      wall.setMatrixAt(i, _m);

      const smB = c.sampleAt(sStart + (i + 1) * 6.1);
      const u0 = (i % PW_PANELS) / PW_PANELS, u1 = u0 + 1 / PW_PANELS;
      const b = apos.length / 3;
      for (const [smj, u] of [[sm, u0], [smB, u1]]) {
        _v2.copy(smj.position).addScaledVector(smj.right, lat + 0.24);
        const y = this._edgeY(smj, lat);
        apos.push(_v2.x, y + 0.08, _v2.z, _v2.x, y + 1.03, _v2.z);
        auv.push(u, 0, u, 1);
      }
      // Normal must face the racing surface (+right); winding follows.
      aidx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
    wall.instanceMatrix.needsUpdate = true;
    const pwG = new THREE.BufferGeometry();
    pwG.setAttribute('position', new THREE.Float32BufferAttribute(apos, 3));
    pwG.setAttribute('uv', new THREE.Float32BufferAttribute(auv, 2));
    pwG.setIndex(aidx);
    pwG.computeVertexNormals();
    group.add(wall, new THREE.Mesh(pwG, pwAdMat));

    // Equipment on the garage apron.
    const stackGeo = assets.geometry('env/pitstack', () => {
      const k = new Kit(0.8);
      for (let i = 0; i < 5; i++) k.cyl(0.34, 0.24, 10, { y: 0.13 + i * 0.25, colour: 0x1e1e20 });
      return k.build();
    });
    const trolleyGeo = assets.geometry('env/trolley', () => new Kit(0.8)
      .box(1.6, 0.78, 0.72, { y: 0.5, colour: 0xd8dbde })
      .box(1.7, 0.09, 0.84, { y: 0.94, colour: 0xa8adb2 })
      .box(0.09, 0.55, 0.09, { x: -0.75, y: 1.22, colour: 0x8d9298 })
      .build());
    const kitMat = assets.material('env/pitkit', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.88, metalness: 0.05, envMapIntensity: 0.65,
    }));

    const stackM = [], trolleyM = [], crew = [];
    const rng = this.rng;
    for (let i = 0; i < nBoxes; i++) {
      const s = boxS(i);
      for (let j = 0; j < 4; j++) {
        const smj = c.sampleAt(s + (j < 2 ? -5.2 : 5.2));
        const lat = outer + 3.4 + (j % 2) * 1.05;
        _v.copy(smj.position).addScaledVector(smj.right, lat);
        _v.y = pitY(smj, lat) + 0.02;
        this._alongTrack(smj, _q);
        _m.compose(_v, _q, _one);
        stackM.push(_m.clone());
      }
      for (let j = 0; j < 2; j++) {
        const smj = c.sampleAt(s + (j ? 7.2 : -7.2));
        const lat = outer + 6.0;
        _v.copy(smj.position).addScaledVector(smj.right, lat);
        _v.y = pitY(smj, lat) + 0.02;
        this._alongTrack(smj, _q);
        _m.compose(_v, _q, _one);
        trolleyM.push(_m.clone());
      }
      for (let j = 0; j < 8; j++) {
        const smj = c.sampleAt(s + (rng() - 0.5) * 11);
        const lat = inner - 2.2 - rng() * 9;
        _v.copy(smj.position).addScaledVector(smj.right, lat);
        _v.y = pitY(smj, lat) + 0.02;
        crew.push({ p: _v.clone(), q: this._faceTrack(smj, -1, new THREE.Quaternion()) });
      }
    }
    const stacks = new THREE.InstancedMesh(stackGeo, kitMat, stackM.length);
    stacks.castShadow = stacks.receiveShadow = true;
    stackM.forEach((m, i) => stacks.setMatrixAt(i, m));
    stacks.instanceMatrix.needsUpdate = true;
    const trolleys = new THREE.InstancedMesh(trolleyGeo, kitMat, trolleyM.length);
    trolleys.castShadow = trolleys.receiveShadow = true;
    trolleyM.forEach((m, i) => trolleys.setMatrixAt(i, m));
    trolleys.instanceMatrix.needsUpdate = true;
    group.add(stacks, trolleys);
    group.add(this._spriteCrowd(crew, 1.62, 'PitCrew'));
    return group;
  }

  // -- gantries, lights and signage -----------------------------------------

  _buildGantries() {
    const c = this.circuit;
    const group = new THREE.Group();
    group.name = 'Gantries';
    const span = c.halfWidth * 2 + 22;

    const gantryGeo = assets.geometry('env/gantry', () => {
      const k = new Kit(0.35);
      const legH = 9.8;
      for (const dy of [-0.55, 0.55]) {
        for (const dz of [-0.5, 0.5]) k.box(span, 0.20, 0.20, { y: legH + dy, z: dz });
      }
      const bays = 22;
      for (let i = 0; i <= bays; i++) {
        const x = -span / 2 + (i * span) / bays;
        k.box(0.13, 1.35, 0.13, { x, y: legH, z: -0.5, rz: 0.55 * (i % 2 ? 1 : -1) });
        k.box(0.13, 1.35, 0.13, { x, y: legH, z: 0.5, rz: 0.55 * (i % 2 ? -1 : 1) });
        if (i % 2 === 0) k.box(0.13, 0.13, 1.2, { x, y: legH + 0.55 });
      }
      for (const side of [-1, 1]) {
        const lx = side * (span / 2 - 0.6);
        for (const dz of [-0.55, 0.55]) {
          k.box(0.26, legH, 0.26, { x: lx, y: legH / 2, z: dz });
          k.box(0.26, legH, 0.26, { x: lx - side * 1.15, y: legH / 2, z: dz });
        }
        for (let i = 0; i < 7; i++) {
          k.box(1.55, 0.12, 0.12, { x: lx - side * 0.58, y: 0.9 + i * 1.35, z: -0.55 });
          k.box(1.55, 0.12, 0.12, { x: lx - side * 0.58, y: 0.9 + i * 1.35, z: 0.55 });
          k.box(0.12, 1.75, 0.12, { x: lx - side * 0.58, y: 1.5 + i * 1.35, z: -0.55, rz: 0.7 * (i % 2 ? 1 : -1) });
        }
        k.box(2.0, 0.4, 1.7, { x: lx - side * 0.58, y: 0.2, colour: 0xd0d4d8 });
      }
      return k.build();
    });
    const gantryMat = assets.material('env/gantryMat', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(assets.get('env/railMaps', () => setRepeat(cloneMaps(brushedMetal({ roughBase: 0.45 })), 1, 1))),
      vertexColors: true, color: 0xd2d6da, roughness: 0.8, metalness: 0.85, envMapIntensity: 1.2,
    }));
    const bannerW = span - 5, bannerH = 2.1;
    const bannerMat = assets.material('env/gantryBanner', () => new THREE.MeshStandardMaterial({
      map: boardTexture('env/boardGantry', { panels: 8, aspect: (bannerW / 8) / bannerH, seed: 88, height: 160 }),
      roughness: 0.5, metalness: 0.02,
      side: THREE.DoubleSide, envMapIntensity: 0.9,
    }));
    const bannerGeo = new THREE.PlaneGeometry(bannerW, bannerH);

    const place = (s) => {
      const sm = c.sampleAt(s);
      // Face the oncoming cars: X = right, Z = -tangent (right-handed).
      const q = new THREE.Quaternion().setFromRotationMatrix(_m2.makeBasis(
        _fa.copy(sm.right), UP, _fb.copy(sm.tangent).negate()
      ));
      const base = sm.position.clone();
      base.y = this._edgeY(sm, 0) - 0.06;
      const m = new THREE.Mesh(gantryGeo, gantryMat);
      m.position.copy(base);
      m.quaternion.copy(q);
      m.castShadow = true;
      group.add(m);
      const b = new THREE.Mesh(bannerGeo, bannerMat);
      b.position.copy(base).addScaledVector(UP, 11.3);
      b.quaternion.copy(q);
      group.add(b);
      return { sm, q, base };
    };

    const sf = place(0);
    for (const z of c.drsZones) place(z.startS);

    const barGeo = assets.geometry('env/lightbar', () => new Kit(0.5)
      .box(9.6, 1.8, 0.36, { colour: 0x0a0b0d })
      .box(10.0, 0.16, 0.5, { y: 0.98, colour: 0x2a2d31 })
      .box(10.0, 0.16, 0.5, { y: -0.98, colour: 0x2a2d31 })
      .build());
    const barMat = assets.material('env/lightbarMat', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.4, metalness: 0.2, envMapIntensity: 0.8,
    }));
    const bar = new THREE.Mesh(barGeo, barMat);
    bar.position.copy(sf.base).addScaledVector(UP, 8.2);
    bar.quaternion.copy(sf.q);
    group.add(bar);

    const lightGeo = new THREE.SphereGeometry(0.26, 12, 8);
    const lightMat = assets.material('env/startlight', () => new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.25, metalness: 0.1,
      emissive: new THREE.Color(0xff2000), emissiveIntensity: 3.0,
    }));
    const lights = new THREE.InstancedMesh(lightGeo, lightMat, 10);
    lights.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(30), 3);
    for (let i = 0; i < 10; i++) {
      _v.copy(sf.base)
        .addScaledVector(sf.sm.right, ((i % 5) - 2) * 1.8)
        .addScaledVector(UP, 8.2 + (i < 5 ? 0.44 : -0.44));
      _m.compose(_v, sf.q, _one);
      lights.setMatrixAt(i, _m);
    }
    lights.instanceMatrix.needsUpdate = true;
    group.add(lights);
    this.startLights = lights;
    this.setStartLights(2);
    return group;
  }

  /** Light the first `n` columns of the start gantry (0..5; 0 = all out). */
  setStartLights(n) {
    const inst = this.startLights;
    if (!inst || !inst.instanceColor) return;
    for (let i = 0; i < 10; i++) {
      const on = (i % 5) < n;
      _col.setRGB(on ? 1 : 0.05, on ? 0.05 : 0.012, on ? 0.02 : 0.012);
      inst.setColorAt(i, _col);
    }
    inst.instanceColor.needsUpdate = true;
  }

  _buildSignage() {
    const c = this.circuit;
    const group = new THREE.Group();
    group.name = 'Signage';
    const n = c.samples.length;

    const drsDetect = signTexture('env/signDrsDetect', (ctx, w, h) => {
      ctx.fillStyle = '#0b1626'; ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#5f7fb0'; ctx.lineWidth = 8; ctx.strokeRect(6, 6, w - 12, h - 12);
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 118px Helvetica, Arial, sans-serif';
      ctx.fillText('DRS', w / 2, h * 0.38);
      ctx.font = '700 50px Helvetica, Arial, sans-serif';
      ctx.fillStyle = '#9fc4ff';
      ctx.fillText('DETECTION', w / 2, h * 0.76);
    });
    const drsStart = signTexture('env/signDrsStart', (ctx, w, h) => {
      ctx.fillStyle = '#06331c'; ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#3fd07a'; ctx.lineWidth = 8; ctx.strokeRect(6, 6, w - 12, h - 12);
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 128px Helvetica, Arial, sans-serif';
      ctx.fillText('DRS', w / 2, h * 0.40);
      ctx.font = '700 54px Helvetica, Arial, sans-serif';
      ctx.fillStyle = '#8dffbc';
      ctx.fillText('ZONE', w / 2, h * 0.77);
    });
    const distBoards = [50, 100, 150, 200].map((d) => signTexture(`env/signD${d}`, (ctx, w, h) => {
      ctx.fillStyle = '#f2f2ee'; ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = '#20242a'; ctx.lineWidth = 10; ctx.strokeRect(8, 8, w - 16, h - 16);
      ctx.fillStyle = '#15181c'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 160px Helvetica, Arial, sans-serif';
      ctx.fillText(String(d), w / 2, h / 2 + 8);
    }));

    // Collect placements per sign face, then one InstancedMesh per face.
    const groups = new Map();
    const posts = [];
    const add = (tex, key, s, side, wide) => {
      const i = c.sampleIndex(s);
      const sm = c.samples[i];
      if (this.corr.skip[this._ci(i, side)]) return;
      const lat = side * Math.min(this.corr.barrier[this._ci(i, side)] - 1.2, c.halfWidth + 11);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this._vergeY(i, side, lat);
      const q = this._faceTrack(sm, side, new THREE.Quaternion());
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { tex, wide, list: [] }));
      g.list.push({ p: _v.clone(), q });
      posts.push({ p: _v.clone(), q });
    };

    for (const z of c.drsZones) {
      for (const side of [-1, 1]) {
        add(drsDetect, 'drsDetect', z.detectS, side, true);
        add(drsStart, 'drsStart', z.startS, side, true);
      }
    }
    // Braking boards, ONE set per braking zone.
    //
    // The old test fired on every sample that satisfied it, and a corner entry
    // satisfies it for ten or twenty consecutive samples — so each corner got
    // ten or twenty overlapping sets of 50/100/150/200 boards on their white
    // posts, two metres apart. That, not the debris fence, was the white picket
    // fence running the length of the circuit. A braking zone is one EVENT:
    // find its first sample and then refuse to fire again for 200 m.
    let lastBoardI = -1e9;
    for (let i = 0; i < n; i++) {
      const k = Math.abs(c.samples[i].curvature);
      const prev = Math.abs(c.samples[(i - 26 + n) % n].curvature);
      if (k <= 0.0075 || prev >= 0.0018) continue;
      if ((i - lastBoardI) * c.step < 240) continue;
      lastBoardI = i;
      const side = c.samples[i].curvature > 0 ? -1 : 1;
      distBoards.forEach((tex, bi) => add(tex, `d${bi}`, c.wrapS(i * c.step - (50 + bi * 50)), side, false));
    }

    for (const [key, g] of groups) {
      const geo = new THREE.PlaneGeometry(g.wide ? 2.8 : 1.5, g.wide ? 1.4 : 1.5);
      geo.translate(0, g.wide ? 2.3 : 2.0, 0);
      const mat = assets.material(`env/sign-${key}`, () => new THREE.MeshStandardMaterial({
        map: g.tex, roughness: 0.42, metalness: 0.05, side: THREE.DoubleSide, envMapIntensity: 0.9,
      }));
      const inst = new THREE.InstancedMesh(geo, mat, g.list.length);
      g.list.forEach((o, i) => { _m.compose(o.p, o.q, _one); inst.setMatrixAt(i, _m); });
      inst.instanceMatrix.needsUpdate = true;
      inst.castShadow = true;
      group.add(inst);
    }

    if (posts.length) {
      const postGeo = assets.geometry('env/signpost', () => new Kit(0.6)
        .box(0.10, 2.5, 0.10, { x: -0.55, y: 1.25, colour: 0x8d9298 })
        .box(0.10, 2.5, 0.10, { x: 0.55, y: 1.25, colour: 0x8d9298 })
        .box(0.30, 0.14, 0.30, { x: -0.55, y: 0.07, colour: 0x7d8288 })
        .box(0.30, 0.14, 0.30, { x: 0.55, y: 0.07, colour: 0x7d8288 })
        .build());
      const postMat = assets.material('env/signpost', () => new THREE.MeshStandardMaterial({
        color: 0x5f656b, vertexColors: true, roughness: 0.62, metalness: 0.7, envMapIntensity: 0.5,
      }));
      const inst = new THREE.InstancedMesh(postGeo, postMat, posts.length);
      posts.forEach((o, i) => { _m.compose(o.p, o.q, _one); inst.setMatrixAt(i, _m); });
      inst.instanceMatrix.needsUpdate = true;
      inst.castShadow = true;
      group.add(inst);
    }
    return group;
  }

  // -- marshals, towers, floodlights ----------------------------------------

  _buildMarshalPosts() {
    const c = this.circuit;
    const group = new THREE.Group();
    group.name = 'MarshalPosts';

    const postGeo = assets.geometry('env/marshal', () => new Kit(0.5)
      .box(3.3, 2.5, 2.5, { y: 1.25, z: -1.45, colour: 0xe6e8ea })
      .box(3.8, 0.24, 3.0, { y: 2.6, z: -1.45, colour: 0xc4c8cc })
      .box(3.3, 0.12, 0.12, { y: 1.05, z: 0.08, colour: 0xd0d4d8 })
      .box(0.12, 1.1, 0.12, { x: -1.6, y: 0.55, z: 0.08, colour: 0xd0d4d8 })
      .box(0.12, 1.1, 0.12, { x: 1.6, y: 0.55, z: 0.08, colour: 0xd0d4d8 })
      .box(0.10, 3.6, 0.10, { x: 1.8, y: 1.8, z: 0.15, colour: 0xa9aeb3 })
      .box(0.55, 0.30, 0.34, { y: 2.95, z: -1.45, colour: 0xf2c400 })
      .build());
    const mat = assets.material('env/marshalMat', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(assets.get('env/concreteMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.55 })), 1, 1))),
      vertexColors: true, color: 0xffffff, roughness: 0.85, metalness: 0, envMapIntensity: 0.85,
    }));

    const count = Math.max(14, Math.floor(c.length / 165));
    const mats = [], flags = [], crew = [];
    for (let i = 0; i < count; i++) {
      const s = c.wrapS((i + 0.35) * (c.length / count));
      const idx = c.sampleIndex(s);
      const sm = c.samples[idx];
      const side = i % 2 ? 1 : -1;
      if (this.corr.skip[this._ci(idx, side)]) continue;
      const lat = side * (this.corr.barrier[this._ci(idx, side)] + 3.4);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this._vergeY(idx, side, lat);
      const q = this._faceTrack(sm, side, new THREE.Quaternion());
      _m.compose(_v, q, _one);
      mats.push(_m.clone());
      flags.push({ p: _v.clone(), q, cell: i % 2 });
      for (let j = 0; j < 2; j++) {
        const off = new THREE.Vector3((j - 0.5) * 2.4, 0, 1.0).applyQuaternion(q).add(_v);
        crew.push({ p: off, q });
      }
    }
    const inst = new THREE.InstancedMesh(postGeo, mat, mats.length);
    inst.castShadow = inst.receiveShadow = true;
    mats.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    group.add(this._spriteCrowd(crew, 1.62, 'Marshals'));
    if (flags.length) group.add(this._flagField(flags, 1.15, 0.75, 1.85, 3.9, 2, 0.15));
    return group;
  }

  _buildTowers() {
    const c = this.circuit;
    const group = new THREE.Group();
    group.name = 'Towers';

    const tvGeo = assets.geometry('env/tvtower', () => {
      const k = new Kit(0.5);
      const H = 11;
      for (const [dx, dz] of [[-0.9, -0.9], [0.9, -0.9], [-0.9, 0.9], [0.9, 0.9]]) {
        k.box(0.16, H, 0.16, { x: dx, y: H / 2, z: dz });
      }
      for (let i = 1; i * 1.5 < H; i++) {
        const y = i * 1.5;
        k.box(1.95, 0.1, 0.1, { y, z: -0.9 });
        k.box(1.95, 0.1, 0.1, { y, z: 0.9 });
        k.box(0.1, 0.1, 1.95, { y, x: -0.9 });
        k.box(0.1, 0.1, 1.95, { y, x: 0.9 });
        k.box(0.09, 2.2, 0.09, { y: y + 0.75, z: -0.9, rz: 0.62 * (i % 2 ? 1 : -1) });
      }
      k.box(2.8, 0.14, 2.8, { y: H, colour: 0xd6dade });
      k.box(2.8, 0.95, 0.1, { y: H + 0.48, z: 1.4, colour: 0xb9bec3 });
      k.box(2.8, 0.95, 0.1, { y: H + 0.48, z: -1.4, colour: 0xb9bec3 });
      k.box(0.55, 0.42, 1.05, { y: H + 1.15, z: -0.5, colour: 0x24272b });
      k.cyl(0.13, 0.55, 10, { y: H + 1.15, z: -1.25, rx: Math.PI / 2, colour: 0x15171a });
      k.box(0.1, 1.1, 0.1, { y: H + 0.55, z: -0.5, colour: 0x3a3e43 });
      return k.build();
    });
    const metalMat = assets.material('env/towerMat', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(assets.get('env/railMaps', () => setRepeat(cloneMaps(brushedMetal({ roughBase: 0.45 })), 1, 1))),
      vertexColors: true, color: 0xc8ccd0, roughness: 0.82, metalness: 0.8, envMapIntensity: 1.15,
    }));

    const tvSpots = [0.05, 0.12, 0.20, 0.26, 0.33, 0.40, 0.47, 0.54, 0.61, 0.68, 0.75, 0.82, 0.89, 0.96];
    const tvM = [];
    tvSpots.forEach((f, i) => {
      const idx = c.sampleIndex(f * c.length);
      const sm = c.samples[idx];
      const side = i % 2 ? 1 : -1;
      if (this.corr.skip[this._ci(idx, side)]) return;
      const lat = side * (this.corr.barrier[this._ci(idx, side)] + 5.5);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this._vergeY(idx, side, lat);
      _m.compose(_v, this._faceTrack(sm, side, _q), _one);
      tvM.push(_m.clone());
    });
    if (tvM.length) {
      const tv = new THREE.InstancedMesh(tvGeo, metalMat, tvM.length);
      tv.castShadow = true;
      tvM.forEach((m, i) => tv.setMatrixAt(i, m));
      tv.instanceMatrix.needsUpdate = true;
      group.add(tv);
    }

    const pylonGeo = assets.geometry('env/pylon', () => {
      const k = new Kit(0.4);
      const H = 36;
      for (const [dx, dz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        k.box(0.28, H, 0.28, { x: dx * 0.95, y: H / 2, z: dz * 0.95 });
      }
      for (let i = 1; i * 3 < H; i++) {
        const y = i * 3;
        k.box(2.1, 0.13, 0.13, { y, z: -0.95 });
        k.box(2.1, 0.13, 0.13, { y, z: 0.95 });
        k.box(0.13, 0.13, 2.1, { y, x: -0.95 });
        k.box(0.12, 3.5, 0.12, { y: y + 1.5, z: -0.95, rz: 0.5 * (i % 2 ? 1 : -1) });
        k.box(0.12, 3.5, 0.12, { y: y + 1.5, z: 0.95, rz: 0.5 * (i % 2 ? -1 : 1) });
      }
      k.box(8.0, 0.5, 1.5, { y: H + 0.5, colour: 0x9aa0a6 });
      for (let i = -3; i <= 3; i++) {
        k.box(0.95, 0.95, 0.36, { x: i * 1.05, y: H + 1.4, z: 0.45, rx: 0.45, colour: 0xf8f9f4 });
      }
      return k.build();
    });
    const pylonSpots = [0.05, 0.17, 0.28, 0.39, 0.5, 0.62, 0.74, 0.86, 0.95];
    const pylons = new THREE.InstancedMesh(pylonGeo, metalMat, pylonSpots.length);
    pylons.castShadow = true;
    pylonSpots.forEach((f, i) => {
      const idx = c.sampleIndex(f * c.length);
      const sm = c.samples[idx];
      const side = i % 3 === 0 ? -1 : 1;
      const lat = side * (this.corr.barrier[this._ci(idx, side)] + 24);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this.terrainHeightAt(_v.x, _v.z);
      _m.compose(_v, this._faceTrack(sm, side, _q), _one);
      pylons.setMatrixAt(i, _m);
    });
    pylons.instanceMatrix.needsUpdate = true;
    group.add(pylons);
    return group;
  }

  /**
   * The paddock clutter that actually lives behind an F1 barrier: portable
   * cabins, hospitality marquees, recovery trucks, spare tyre stacks and
   * stacked crash-barrier sections.
   *
   * A race weekend is a temporary town. Without it the space between the
   * barrier and the countryside is empty grass, and empty grass is the single
   * biggest reason a circuit reads as a model rather than a place. Everything
   * here is one instanced draw per archetype and sits on or beside the service
   * road, so it costs six draw calls for the whole lap.
   */
  _buildTracksideFurniture() {
    const c = this.circuit;
    const n = c.samples.length;
    const group = new THREE.Group();
    group.name = 'TracksideFurniture';
    const rng = makeRng(hashSeed('furniture'));

    const cabin = assets.geometry('env/cabin', () => new Kit(0.35)
      .box(6.0, 2.55, 2.9, { y: 1.28, colour: 0xdfe2e0 })
      .box(6.2, 0.22, 3.1, { y: 2.62, colour: 0xb9bdbb })
      .box(6.0, 0.16, 2.9, { y: 0.10, colour: 0x8f9391 })
      .box(0.9, 1.95, 0.10, { x: -2.0, y: 1.0, z: 1.48, colour: 0x9aa39c })
      .box(2.6, 0.95, 0.08, { x: 1.2, y: 1.65, z: 1.48, colour: 0x6d7f88 })
      .box(0.28, 0.30, 0.28, { x: -2.4, y: 0.15, z: 1.2, colour: 0x6f7472 })
      .box(0.28, 0.30, 0.28, { x: 2.4, y: 0.15, z: 1.2, colour: 0x6f7472 })
      .build());

    const marquee = assets.geometry('env/marquee', () => {
      const k = new Kit(0.3);
      const W = 12, D = 8, H = 2.6, RIDGE = 1.7;
      // Two roof slopes + gable ends + corner legs.
      const pitch = Math.atan2(RIDGE, D / 2);
      const slope = Math.hypot(RIDGE, D / 2);
      k.box(W, 0.10, slope, { y: H + RIDGE / 2, z: -D / 4, rx: pitch, colour: 0xf2f0ea });
      k.box(W, 0.10, slope, { y: H + RIDGE / 2, z: D / 4, rx: -pitch, colour: 0xf2f0ea });
      for (const sx of [-1, 1]) {
        k.box(0.12, H, 0.12, { x: sx * (W / 2 - 0.2), y: H / 2, z: -D / 2 + 0.2, colour: 0xc8ccca });
        k.box(0.12, H, 0.12, { x: sx * (W / 2 - 0.2), y: H / 2, z: D / 2 - 0.2, colour: 0xc8ccca });
        k.box(0.12, H, 0.12, { x: sx * (W / 2 - 0.2), y: H / 2, z: 0, colour: 0xc8ccca });
      }
      k.box(W, H * 0.9, 0.08, { y: H * 0.45, z: -D / 2 + 0.2, colour: 0xeceae4 });
      k.box(0.20, RIDGE, D, { y: H + RIDGE / 2, colour: 0xe6e4de });
      return k.build();
    });

    const truck = assets.geometry('env/recovery', () => new Kit(0.4)
      .box(2.5, 1.5, 5.6, { y: 1.35, z: 0.6, colour: 0xd8d2c4 })     // flatbed body
      .box(2.4, 1.6, 2.2, { y: 1.5, z: -3.2, colour: 0xd05a2a })     // cab
      .box(2.2, 0.7, 2.0, { y: 2.5, z: -3.1, colour: 0x37424c })     // cab glass
      .box(0.35, 0.45, 5.4, { x: -1.28, y: 0.62, z: 0.6, colour: 0x26292c })
      .box(0.35, 0.45, 5.4, { x: 1.28, y: 0.62, z: 0.6, colour: 0x26292c })
      .box(0.5, 0.5, 3.6, { y: 2.6, z: 1.2, ry: 0.0, colour: 0xb8b2a4 })   // crane boom
      .box(2.5, 0.22, 0.5, { y: 2.28, z: -2.0, colour: 0xf0c400 })
      .build());

    const stack = assets.geometry('env/sparetyres', () => {
      const k = new Kit(1.2);
      for (let r = 0; r < 3; r++) {
        for (let i = 0; i < 4; i++) {
          k.cyl(0.35, 0.24, 10, { x: (r - 1) * 0.78, y: 0.13 + i * 0.25, colour: i % 2 ? 0x2b2b2d : 0x232326 });
        }
      }
      return k.build();
    });

    const mat = assets.material('env/furniture', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(assets.get('env/concreteMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.55 })), 1, 1))),
      vertexColors: true, color: 0xffffff, roughness: 0.82, metalness: 0.02, envMapIntensity: 0.7,
    }));

    // kind -> matrices. Each site gets a coherent little compound.
    const sets = { cabin: [], marquee: [], truck: [], stack: [] };
    const SITES = 26;
    for (let k = 0; k < SITES; k++) {
      const s = c.wrapS((k + 0.42) * (c.length / SITES) + (rng() - 0.5) * 60);
      const i = c.sampleIndex(s);
      const side = rng() < 0.5 ? -1 : 1;
      if (this.corr.skip[this._ci(i, side)]) continue;
      const sm = c.samples[i];
      const q = this._faceTrack(sm, side, new THREE.Quaternion());
      const basis = new THREE.Matrix4().makeRotationFromQuaternion(q);
      const b = this.corr.barrier[this._ci(i, side)];
      const roll = rng();

      // `out` is metres OUTWARD from the barrier face. The faceTrack basis has
      // local +Z pointing at the track, so outward is -Z.
      const put = (list, dx, out, extraYaw, sc = 1) => {
        const local = _v3.set(dx, 0, -out).applyMatrix4(basis);
        _v.copy(sm.position).addScaledVector(sm.right, side * b).add(local);
        _v.y = this._vergeY(i, side, side * (b + out)) + 0.02;
        _q.copy(q).multiply(_qb.setFromAxisAngle(UP, extraYaw));
        _m.compose(_v, _q, _v2.set(sc, sc, sc));
        list.push(_m.clone());
      };

      if (roll < 0.34) {
        const rows = 2 + Math.floor(rng() * 2);
        for (let r = 0; r < rows; r++) put(sets.cabin, (r - (rows - 1) / 2) * 6.6, 11.5 + rng() * 1.5, (rng() - 0.5) * 0.05);
        put(sets.stack, -10.5, 9.2, rng());
      } else if (roll < 0.62) {
        put(sets.marquee, (rng() - 0.5) * 6, 14.0, (rng() - 0.5) * 0.06);
        put(sets.cabin, 11.5, 12.0, (rng() - 0.5) * 0.1);
      } else if (roll < 0.85) {
        put(sets.truck, (rng() - 0.5) * 4, 6.2, Math.PI * 0.5 + (rng() - 0.5) * 0.2);
        put(sets.stack, 7.5, 6.6, rng());
        put(sets.cabin, -9.0, 10.5, (rng() - 0.5) * 0.1);
      } else {
        for (let r = 0; r < 3; r++) put(sets.stack, (r - 1) * 2.9, 6.4 + rng() * 1.2, rng());
      }
    }

    for (const [name, geo] of [['cabin', cabin], ['marquee', marquee], ['truck', truck], ['stack', stack]]) {
      const list = sets[name];
      if (!list.length) continue;
      const inst = new THREE.InstancedMesh(geo, mat, list.length);
      inst.castShadow = inst.receiveShadow = true;
      list.forEach((m, idx) => inst.setMatrixAt(idx, m));
      inst.instanceMatrix.needsUpdate = true;
      inst.name = `Furniture-${name}`;
      group.add(inst);
    }
    return group;
  }

  // -- vegetation -----------------------------------------------------------

  /**
   * Instanced grass cards along the verge.
   *
   * This used to be 34 000 near-metre-tall crossed cards scattered out to 55 m
   * past the barrier, tinted at up to 60 % saturation and lit at 1.5 — from any
   * elevated camera it read as a rash of luminous green blobs sitting on the
   * field, which is the single loudest "hobby project" tell in the frame.
   *
   * The replacement is a proper near-field detail layer:
   *   - short (0.30–0.55 m), because that is what mown circuit turf is;
   *   - two crossed quads, not three — half the fill for no visible loss;
   *   - concentrated on the verge, thinning fast past the barrier;
   *   - desaturated (S 0.08–0.22), lit at 1.0, so the cards sit INSIDE the
   *     ground's own tonal range instead of floating above it;
   *   - collapsed to nothing between `FADE` metres, so what you see at range is
   *     the graded ground texture and nothing else.
   */
  _buildGrassTufts() {
    const group = new THREE.Group();
    group.name = 'GrassCards';
    if (this.detail === 'low') return group;
    const c = this.circuit;
    const n = c.samples.length;
    const rng = this.rng;
    const tex = bladeCardTexture('env/blade', 0.34);
    const FADE = new THREE.Vector2(34, 62);

    const card = (() => {
      const a = new THREE.PlaneGeometry(0.58, 0.44);
      a.translate(0, 0.22, 0);
      const b = a.clone(); b.rotateY(Math.PI / 2);
      return mergeGeometries([a, b]);
    })();

    const TOTAL = this.detail === 'medium' ? 18000 : 46000;
    const CH = 20;
    const perChunk = Math.ceil(TOTAL / CH);
    for (let ch = 0; ch < CH; ch++) {
      const mats = [], tints = [], phases = [];
      for (let k = 0; k < perChunk; k++) {
        const i = Math.floor(((ch + rng()) / CH) * n) % n;
        const sm = c.samples[i];
        const side = rng() < 0.5 ? -1 : 1;
        const ix = this._ci(i, side);
        if (this.corr.skip[ix]) continue;
        const inner = c.halfWidth + 1.15 + this.corr.runoff[ix];
        const vergeOuter = this.corr.barrier[ix] + this.corr.tail[ix];
        // Density falls off hard past the barrier — a real verge is mown and
        // dense, the field behind it is a texture, not a scatter.
        const beyond = rng() < 0.18;
        const t = Math.pow(rng(), 0.62);
        const lat = side * (beyond
          ? vergeOuter + Math.pow(rng(), 1.8) * 24
          : lerp(inner + 0.25, vergeOuter, t));
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.addScaledVector(sm.tangent, (rng() - 0.5) * c.step);
        _v.y = (beyond ? this.terrainHeightAt(_v.x, _v.z) : this._vergeY(i, side, lat)) - 0.035;
        _q.setFromAxisAngle(UP, rng() * Math.PI);
        // Tall unmown clumps only appear once you are off the verge.
        const tall = beyond && rng() < 0.30;
        const sc = (tall ? 1.15 : 0.78) + rng() * (tall ? 0.75 : 0.45);
        _m.compose(_v, _q, _v2.set(sc, sc * (0.80 + rng() * 0.55), sc));
        mats.push(_m.clone());
        // Hue 0.17–0.23 = yellow-green. Saturation stays low: the blade card
        // already carries the colour, the tint only has to vary it.
        _col.setHSL(0.170 + rng() * 0.060, 0.08 + rng() * 0.14, 0.42 + rng() * 0.30);
        tints.push(_col.r, _col.g, _col.b);
        phases.push(rng());
      }
      if (!mats.length) continue;
      const g = card.clone();
      g.setAttribute('aTint', new THREE.InstancedBufferAttribute(new Float32Array(tints), 3));
      g.setAttribute('aPhase', new THREE.InstancedBufferAttribute(new Float32Array(phases), 1));
      const uT = { value: 0 };
      this.animated.push(uT);
      const inst = new THREE.InstancedMesh(g, new THREE.ShaderMaterial({
        uniforms: Object.assign({}, THREE.UniformsLib.fog, {
          uMap: { value: tex },
          uLight: { value: new THREE.Color(1.02, 1.02, 0.99) },
          uFade: { value: FADE },
          uTime: uT,
        }),
        vertexShader: TUFT_VERT,
        fragmentShader: TUFT_FRAG,
        side: THREE.DoubleSide,
        fog: true,
      }), mats.length);
      mats.forEach((m, i) => inst.setMatrixAt(i, m));
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      group.add(inst);
    }
    return group;
  }

  _buildTrees() {
    const group = new THREE.Group();
    group.name = 'Trees';
    const c = this.circuit;
    const rng = this.rng;

    const trunkGeo = assets.geometry('env/trunk', () => new Kit(0.7)
      .cyl(0.17, 3.9, 6, { y: 1.95, r2: 0.35 })
      .cyl(0.10, 1.9, 5, { y: 4.3, x: 0.36, rz: -0.42, r2: 0.16 })
      .cyl(0.10, 1.9, 5, { y: 4.2, x: -0.34, rz: 0.45, r2: 0.16 })
      .build());
    const trunkMat = assets.material('env/trunkMat', () => new THREE.MeshStandardMaterial({
      color: 0x4a3a2c, vertexColors: true, roughness: 0.96, metalness: 0, envMapIntensity: 0.45,
    }));

    const canopyGeo = assets.geometry('env/canopy', () => {
      const mk = (w, h, y, ry) => {
        const p = new THREE.PlaneGeometry(w, h);
        p.translate(0, y, 0);
        p.rotateY(ry);
        return p;
      };
      return mergeGeometries([
        mk(6.8, 7.1, 6.0, 0),
        mk(6.3, 6.6, 5.7, Math.PI / 2),
        mk(4.8, 4.6, 7.6, Math.PI / 4),
        mk(4.4, 4.2, 4.5, -Math.PI / 3),
      ]);
    });
    const canopyMat = assets.material('env/canopyMat', () => new THREE.MeshStandardMaterial({
      map: foliageSprite({}),
      alphaTest: 0.45, side: THREE.DoubleSide,
      roughness: 0.92, metalness: 0, envMapIntensity: 0.8,
      color: 0xffffff,
    }));

    const COUNT = this.detail === 'low' ? 500 : 2200;
    const trunkM = [], tints = [];
    let placed = 0, tries = 0;
    while (placed < COUNT && tries < COUNT * 30) {
      tries++;
      const cx = lerp(this.bounds.minX - 400, this.bounds.maxX + 400, rng());
      const cz = lerp(this.bounds.minZ - 400, this.bounds.maxZ + 400, rng());
      const cluster = 5 + Math.floor(rng() * 14);
      const spread = 12 + rng() * 48;
      for (let j = 0; j < cluster && placed < COUNT; j++) {
        const x = cx + (rng() - 0.5) * spread * 2;
        const z = cz + (rng() - 0.5) * spread * 2;
        const f = this._sampleField(x, z);
        if (f.d < 160) {
          const near = c.nearest(_v.set(x, 0, z));
          const side = near.lateral < 0 ? -1 : 1;
          if (Math.abs(near.lateral) < this.corr.carve[this._ci(c.sampleIndex(near.s), side)] + 16) continue;
        }
        const y = this.terrainHeightAt(x, z) - 0.3;
        const s = 0.8 + rng() * 1.15;
        _q.setFromAxisAngle(UP, rng() * Math.PI * 2);
        _m.compose(_v.set(x, y, z), _q, _v2.set(s, s * (0.85 + rng() * 0.5), s));
        trunkM.push(_m.clone());
        // Deciduous canopy in summer sun: olive to grey-green, never a primary.
        _col.setHSL(0.175 + rng() * 0.075, 0.13 + rng() * 0.20, 0.20 + rng() * 0.18);
        tints.push(_col.r, _col.g, _col.b);
        placed++;
      }
    }

    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, placed);
    const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, placed);
    canopies.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(tints), 3);
    canopies.castShadow = true;
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    for (let i = 0; i < placed; i++) {
      trunks.setMatrixAt(i, trunkM[i]);
      canopies.setMatrixAt(i, trunkM[i]);
    }
    trunks.instanceMatrix.needsUpdate = true;
    canopies.instanceMatrix.needsUpdate = true;
    if (canopies.instanceColor) canopies.instanceColor.needsUpdate = true;
    group.add(trunks, canopies);

    // Hedges just beyond the verge.
    const bushGeo = assets.geometry('env/bush', () => {
      // Long-axis card + a short cross card: a hedge section, not a ball.
      const a = new THREE.PlaneGeometry(5.4, 1.7); a.translate(0, 0.85, 0);
      const b = new THREE.PlaneGeometry(1.5, 1.5); b.translate(0, 0.75, 0); b.rotateY(Math.PI / 2);
      return mergeGeometries([a, b]);
    });
    // Hedgerows, not bushes. The old layer put 2.8 m saturated foliage blobs
    // as close as 1 m outside the terrain carve, which from a TV tower is a
    // field of green spots. A hedgerow is a LINE — it follows a field boundary,
    // it is long and low, it is dark, and it starts well back from the circuit.
    const bushMat = assets.material('env/bushMat', () => new THREE.MeshStandardMaterial({
      map: foliageSprite({ hue: 0.24 }), alphaTest: 0.5, side: THREE.DoubleSide,
      roughness: 0.96, metalness: 0, envMapIntensity: 0.45, color: 0x5e6b46,
    }));
    const bushes = [];
    const n = c.samples.length;
    for (let clump = 0; clump < 70; clump++) {
      const i0 = Math.floor(rng() * n);
      const side = rng() < 0.5 ? -1 : 1;
      if (this.corr.skip[this._ci(i0, side)]) continue;
      const d0 = this.corr.carve[this._ci(i0, side)] + 60 + rng() * 130;
      const span = 18 + Math.floor(rng() * 26);
      // One card per 2 m against a 5.4 m card: nearly threefold overlap, which
      // is what turns a row of alpha sprites into one continuous hedge rather
      // than the line of dark blobs a sparser spacing gives.
      for (let j = 0; j < span; j++) {
        const i = (i0 + j) % n;
        const sm = c.samples[i];
        const lat = side * (d0 + (rng() - 0.5) * 2.5);
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.addScaledVector(sm.tangent, (rng() - 0.5) * c.step);
        _v.y = this.terrainHeightAt(_v.x, _v.z) - 0.30;
        this._alongTrack(sm, _q);
        const s = 0.8 + rng() * 0.5;
        _m.compose(_v, _q, _v2.set(s, s * (0.62 + rng() * 0.30), s));
        bushes.push(_m.clone());
      }
    }
    if (bushes.length) {
      const bush = new THREE.InstancedMesh(bushGeo, bushMat, bushes.length);
      bush.castShadow = true;
      bushes.forEach((m, i) => bush.setMatrixAt(i, m));
      bush.instanceMatrix.needsUpdate = true;
      group.add(bush);
    }
    return group;
  }

  // -- distant landscape ----------------------------------------------------

  /**
   * Six real building archetypes, modelled at TRUE metric size.
   *
   * That matters: the old skyline was one unit cube stretched per instance, so
   * every façade sampled the same UV range whatever its size, every silhouette
   * was the same rectangle, and the whole ring collapsed into a single flat
   * cut-out. Modelling at real size means the window grid comes out at a
   * believable 2 m pitch on a 40 m block and on a 130 m tower alike, and the
   * roof clutter is in proportion.
   */
  _cityGeometry(kind) {
    return assets.geometry(`env/city-${kind}`, () => {
      const k = new Kit(1 / 8);
      if (kind === 0) {                                   // office slab
        k.box(34, 52, 22, { y: 26 });
        k.box(35.2, 1.1, 23.2, { y: 52.4, colour: 0xa9b0b6 });
        k.box(14, 3.4, 10, { y: 54.3, x: -5, colour: 0x99a0a6 });
        k.box(1.0, 7.0, 1.0, { y: 56.0, x: 9, colour: 0x8b9298 });
      } else if (kind === 1) {                            // stepped tower
        k.box(30, 34, 26, { y: 17 });
        k.box(24, 30, 21, { y: 49 });
        k.box(17, 26, 15, { y: 77 });
        k.box(18, 1.2, 16, { y: 90.4, colour: 0xa9b0b6 });
        k.cyl(0.55, 16, 6, { y: 98.5, colour: 0x8b9298 });
      } else if (kind === 2) {                            // warehouse / shed
        k.box(62, 11, 34, { y: 5.5, colour: 0xc4c7c2 });
        k.box(63.4, 1.6, 35.4, { y: 11.6, colour: 0x9ba1a5 });
        for (let i = -1; i <= 1; i++) {
          k.box(4.4, 1.1, 33, { x: i * 15, y: 12.5, colour: 0xb6bcc0 });
        }
        k.box(9, 4.2, 7, { x: 24, y: 2.1, colour: 0xb0b4b0 });
      } else if (kind === 3) {                            // silo cluster
        for (let i = 0; i < 4; i++) {
          k.cyl(4.6, 26, 12, { x: (i - 1.5) * 10.2, y: 13, colour: 0xcbcec8 });
          k.cyl(4.8, 1.4, 12, { x: (i - 1.5) * 10.2, y: 26.3, colour: 0x9ea4a8 });
        }
        k.box(44, 6, 12, { y: 3, z: 10, colour: 0xa8aca8 });
      } else if (kind === 4) {                            // chimney
        k.cyl(3.6, 78, 14, { y: 39, r2: 2.2 });
        for (let i = 0; i < 3; i++) k.cyl(2.55 + i * 0.28, 5.0, 14, { y: 66 - i * 18, colour: 0xb4623c });
        k.box(16, 9, 12, { y: 4.5, z: 9, colour: 0xa5a9a5 });
      } else {                                            // glass high-rise
        k.box(23, 118, 23, { y: 59, colour: 0x9fb0bd });
        k.box(24.4, 1.4, 24.4, { y: 118.9, colour: 0xa9b0b6 });
        k.box(11, 5.0, 11, { y: 121.8, colour: 0x939aa0 });
        k.cyl(0.5, 22, 6, { y: 135.5, colour: 0x8b9298 });
        // A podium: towers meet the ground on something wider, and that is
        // most of what stops a skyline reading as sticks pushed into fog.
        k.box(38, 13, 34, { y: 6.5, colour: 0xb2b7ba });
      }
      return k.build();
    });
  }

  /** Facade: 4 bays x 4 floors per tile, with spandrels and reveals. */
  _facadeTexture() {
    return canvasTexture('env/facade', 256, 256, (ctx, w, h) => {
      const r = makeRng(hashSeed('facade'));
      ctx.fillStyle = '#b9bcbd';
      ctx.fillRect(0, 0, w, h);
      const bays = 4, floors = 4;
      const bw = w / bays, fh = h / floors;
      for (let f = 0; f < floors; f++) {
        // Spandrel band between floors.
        ctx.fillStyle = `rgb(${152 + Math.floor(r() * 14)},${156 + Math.floor(r() * 14)},${158 + Math.floor(r() * 14)})`;
        ctx.fillRect(0, f * fh, w, fh * 0.30);
        for (let b = 0; b < bays; b++) {
          const gx = b * bw + bw * 0.16, gy = f * fh + fh * 0.34;
          const gw = bw * 0.68, gh = fh * 0.52;
          const lit = 0.30 + r() * 0.42;
          ctx.fillStyle = `rgb(${Math.round(96 * lit + 34)},${Math.round(112 * lit + 40)},${Math.round(132 * lit + 48)})`;
          ctx.fillRect(gx, gy, gw, gh);
          // Reveal: the glass sits back from the frame, so it has a top shadow.
          ctx.fillStyle = 'rgba(0,0,0,0.28)';
          ctx.fillRect(gx, gy, gw, gh * 0.16);
          if (r() < 0.22) {                     // blind pulled down
            ctx.fillStyle = 'rgba(226,224,214,0.62)';
            ctx.fillRect(gx, gy, gw, gh * (0.25 + r() * 0.4));
          }
          ctx.fillStyle = 'rgba(255,255,255,0.14)';
          ctx.fillRect(gx + gw * 0.46, gy, Math.max(1, gw * 0.05), gh);
        }
      }
      // Vertical mullion line at every bay join.
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      for (let b = 0; b <= bays; b++) ctx.fillRect(b * bw - 1, 0, 2, h);
      // Weathering streaks down the whole tile.
      ctx.globalAlpha = 0.10;
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = r() < 0.5 ? '#5c6166' : '#e6e8e6';
        ctx.fillRect(r() * w, 0, 1 + r() * 3, h);
      }
      ctx.globalAlpha = 1;
    });
  }

  /**
   * The skyline, in three depth bands.
   *
   * A city on the horizon is not a silhouette — it is a *sequence* of them,
   * each one hazier than the last, and it is the overlap between the bands that
   * reads as distance. One ring at one radius in one grey cannot do that, no
   * matter how good the aerial-perspective shader in front of it is.
   *
   * Everything sits on the real terrain height, sunk 2.5 m so no plinth ever
   * floats over a hillside, and the near band is deliberately close enough
   * (350–950 m) that the fog has not yet eaten its contrast.
   */
  _buildDistantBuildings() {
    const group = new THREE.Group();
    group.name = 'Skyline';
    const rng = this.rng;

    const facade = this._facadeTexture();
    const cityMaps = assets.get('env/cityMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.4, key: 'city' })), 1, 1));
    const mat = assets.material('env/buildingMat', () => new THREE.MeshStandardMaterial({
      map: facade,
      normalMap: cityMaps.normalMap,
      roughnessMap: cityMaps.ormMap,
      normalScale: new THREE.Vector2(0.35, 0.35),
      vertexColors: true, color: 0xffffff,
      roughness: 0.86, metalness: 0.04, envMapIntensity: 0.9,
    }));

    // kinds, count, radius range, scale range, vertical lift bias
    const bands = [
      { kinds: [2, 2, 3, 4, 2], n: 120, r0: 320, r1: 900, s0: 0.75, s1: 1.30, tone: [0.26, 0.28] },
      { kinds: [0, 1, 2, 0, 5, 3], n: 170, r0: 800, r1: 1900, s0: 0.80, s1: 1.55, tone: [0.32, 0.30] },
      { kinds: [5, 1, 0, 5, 1], n: 110, r0: 1700, r1: 3600, s0: 1.35, s1: 2.6, tone: [0.40, 0.30] },
    ];

    for (let bi = 0; bi < bands.length; bi++) {
      const b = bands[bi];
      const buckets = new Map();
      for (let i = 0; i < b.n; i++) {
        const kind = b.kinds[Math.floor(rng() * b.kinds.length)];
        // Jittered angular sequence: clusters and gaps, never a picket ring.
        const a = ((i + rng() * 0.9) / b.n) * Math.PI * 2;
        const r = this.radius + lerp(b.r0, b.r1, Math.pow(rng(), 0.7));
        _v.set(this.centre.x + Math.cos(a) * r, 0, this.centre.z + Math.sin(a) * r);
        _v.y = this.terrainHeightAt(_v.x, _v.z) - 2.5;
        const s = lerp(b.s0, b.s1, Math.pow(rng(), 1.4));
        _v2.set(s * (0.82 + rng() * 0.42), s * (0.78 + rng() * 0.55), s * (0.82 + rng() * 0.42));
        _q.setFromAxisAngle(UP, rng() * Math.PI * 2);
        _m.compose(_v, _q, _v2);
        let list = buckets.get(kind);
        if (!list) buckets.set(kind, (list = { m: [], c: [] }));
        list.m.push(_m.clone());
        // Value spread is what makes a hazy skyline read as many buildings:
        // concrete, glass and rendered brick are two stops apart in real life.
        const g = b.tone[0] + rng() * b.tone[1];
        const cool = 0.94 + rng() * 0.16;
        list.c.push(g * (2.0 - cool) * 0.98, g, g * cool);
      }
      for (const [kind, list] of buckets) {
        const inst = new THREE.InstancedMesh(this._cityGeometry(kind), mat, list.m.length);
        inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(list.c), 3);
        list.m.forEach((m, i) => inst.setMatrixAt(i, m));
        inst.instanceMatrix.needsUpdate = true;
        inst.instanceColor.needsUpdate = true;
        inst.name = `City${bi}-${kind}`;
        group.add(inst);
      }
    }
    setShadows(group, false, false);
    return group;
  }
}
