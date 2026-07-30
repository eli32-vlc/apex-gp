/**
 * APEX GP — tyres, rims, brakes and the double-wishbone suspension linkage.
 *
 * Each corner is a small kinematic chain, all expressed in CAR-LOCAL space:
 *
 *   travelPivot (Group)   vertical travel, y = TYRE_RADIUS - squash + travel
 *     steerPivot (Group)  rotation.y = steer angle (front axle only)
 *       spinGroup (Group) rotation.x = wheel angle
 *         tyre, compound band, marbles, rim barrel, aero cover, nut, disc
 *       upright, caliper, brake drum + vanes   (steer, do not spin)
 *
 * The wishbones, track rod and pushrod are unit-length aerofoil sections
 * re-oriented every frame between a chassis-side pickup and an upright-side
 * pickup, so the linkage genuinely follows the wheel.
 *
 * TYRE SPEC (2022-onward 18" Pirelli proportions)
 *   front 305/720-R18 -> section 0.305 m, outer diameter 0.720 m
 *   rear  405/720-R18 -> section 0.405 m, outer diameter 0.720 m
 * The tyre is lathed from a shared cross-section profile; `v` runs 0 at the
 * inner bead, 0.5 at the crown, 1 at the OUTER bead (the mesh is mirrored per
 * side, so v = 1 always faces outboard and the moulded lettering reads the
 * right way round on both sides of the car).
 *
 * Under load the tyre is flattened against the road and the sidewall bulges,
 * both in the vertex shader, un-rotated by the current wheel angle so the flat
 * spot stays at the bottom while the tyre spins.
 *
 * PUBLIC API
 *   buildWheelSet(materials, opts) -> WheelSet
 *   WheelSet.setSteer(rad)                  front wheels, +ve = turn right
 *   WheelSet.setSpin([fl,fr,rl,rr])         absolute wheel angle, radians
 *   WheelSet.setSuspension([fl,fr,rl,rr])   travel in metres, +ve = compressed
 *   WheelSet.setCompound('soft'|'medium'|'hard'|'inter'|'wet')
 *   WheelSet.setBrakeGlow(t | [fl,fr,rl,rr])   0..1 of peak disc temperature
 *   WheelSet.setTyreTemp([degC x4])         drives the hot-rubber sheen
 *   WheelSet.setRubberPickup(0..1)          marbles / pickup on the shoulders
 *   WheelSet.setWheelBlur(0..1)             manual override; otherwise automatic
 *   WheelSet.wheels[i]                      { travelPivot, steerPivot, spinGroup, ... }
 *
 * Wheel order is ALWAYS [frontLeft, frontRight, rearLeft, rearRight].
 */

import * as THREE from 'three';
import { assets, mergeGeometries } from '../core/assets.js';
import { clamp, lerp, makeRng, hashSeed } from '../core/rng.js';
import { COMPOUND_COLOURS } from '../textures/procedural.js';

export const TYRE_RADIUS = 0.360;          // 720 mm outer diameter
export const TYRE_HALF_WIDTH_FRONT = 0.1525;  // 305 section
export const TYRE_HALF_WIDTH_REAR = 0.2025;   // 405 section
export const RIM_RADIUS = 0.2286;          // 18 inch
/** Static contact-patch flattening at rest, metres. */
export const TYRE_SQUASH_STATIC = 0.0065;
export const COMPOUNDS = ['soft', 'medium', 'hard', 'inter', 'wet'];

const WET_COMPOUNDS = new Set(['inter', 'wet']);

/**
 * `?brakes=0..1` pins a minimum disc temperature. Staged captures reset the
 * cars, so their brakes are stone cold — this is how the heat ramp gets
 * inspected without faking it in the sim.
 */
const BRAKE_FLOOR = (() => {
  if (typeof location === 'undefined') return 0;
  const v = parseFloat(new URLSearchParams(location.search).get('brakes'));
  return Number.isFinite(v) ? clamp(v, 0, 1) : 0;
})();

/**
 * Pirelli marking colours are printed on black rubber, not lit paint — pull
 * them down so the band reads as a moulded stripe instead of a neon ring.
 */
function bandColour(compound) {
  return new THREE.Color(COMPOUND_COLOURS[compound] ?? '#e10600').multiplyScalar(0.52);
}

// ---------------------------------------------------------------------------
// Cross-section profile
// ---------------------------------------------------------------------------

/**
 * Half the tyre cross-section, inner bead -> crown centre, as
 * `[radius, axialFractionOfSectionHalfWidth]`. Points are spaced roughly
 * evenly along the arc so the default LatheGeometry `v` (which is uniform in
 * INDEX, not arc length) is close to uniform in millimetres — that is what
 * lets one texture layout serve both the narrow front and the wide rear.
 */
const HALF_PROFILE = [
  [0.2286, -0.930],   // 0  bead seat on the rim flange
  [0.2360, -0.968],   // 1  sidewall flare
  [0.2500, -0.995],   // 2
  [0.2680, -1.000],   // 3  maximum section width
  [0.2880, -0.994],   // 4
  [0.3060, -0.978],   // 5
  [0.3220, -0.950],   // 6
  [0.3360, -0.916],   // 7  shoulder
  [0.3470, -0.878],   // 8
  [0.3545, -0.830],   // 9
  [0.3585, -0.762],   // 10 tread edge
  [0.3603, -0.640],   // 11
  [0.3611, -0.430],   // 12
  [0.3614, -0.180],   // 13
  [0.3615, 0.000],    // 14 crown centre
];

/** Full profile, inner bead (v=0) -> outer bead (v=1). */
function fullProfile() {
  const out = HALF_PROFILE.map(([r, a]) => [r, a]);
  for (let i = HALF_PROFILE.length - 2; i >= 0; i--) {
    out.push([HALF_PROFILE[i][0], -HALF_PROFILE[i][1]]);
  }
  return out;
}
const PROFILE = fullProfile();
const PROFILE_N = PROFILE.length;                 // 29
const V_OF = (i) => i / (PROFILE_N - 1);

// Landmarks in texture v, used by both the texture bake and the band ring.
const V_TREAD_IN = V_OF(10);        // 0.357 inner tread edge
const V_TREAD_OUT = V_OF(18);       // 0.643 outer tread edge
const V_BAND_A = 0.820;             // compound colour band, outer sidewall
const V_BAND_B = 0.851;
const V_BRAND = 0.782;              // moulded brand wordmark, outboard of the band

/** Linearly interpolate the profile at a texture v. -> [r, aFrac] */
function profileAtV(v) {
  const f = clamp(v, 0, 1) * (PROFILE_N - 1);
  const i = Math.min(PROFILE_N - 2, Math.floor(f));
  const t = f - i;
  return [lerp(PROFILE[i][0], PROFILE[i + 1][0], t), lerp(PROFILE[i][1], PROFILE[i + 1][1], t)];
}

// ---------------------------------------------------------------------------
// Tyre textures — baked here rather than in textures/procedural.js because the
// layout is tied to this module's lathe profile.
// ---------------------------------------------------------------------------

function canvas2d(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return { c, x: c.getContext('2d', { willReadFrequently: true }) };
}

/** A small tileable grain tile, drawn repeatedly instead of per-pixel loops. */
function grainTile(seed, contrast) {
  const N = 256;
  const { c, x } = canvas2d(N, N);
  const img = x.createImageData(N, N);
  const rng = makeRng(hashSeed(seed));
  for (let i = 0; i < N * N; i++) {
    const v = 128 + (rng() - 0.5) * 255 * contrast;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = clamp(v, 0, 255);
    img.data[i * 4 + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  return c;
}

function tileFill(x, tile, w, h, alpha, scale) {
  x.save();
  x.globalAlpha = alpha;
  x.globalCompositeOperation = 'overlay';
  const s = tile.width * scale;
  for (let py = 0; py < h; py += s) for (let px = 0; px < w; px += s) x.drawImage(tile, px, py, s, s);
  x.restore();
}

/** Sobel a greyscale height canvas into a tangent-space normal map. */
function heightToNormal(hc, strength) {
  const w = hc.width, h = hc.height;
  const src = hc.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const { c, x } = canvas2d(w, h);
  const out = x.createImageData(w, h);
  const at = (px, py) => src[(((py + h) % h) * w + ((px + w) % w)) * 4];
  for (let y = 0; y < h; y++) {
    for (let px = 0; px < w; px++) {
      const dx = (at(px + 1, y) - at(px - 1, y)) / 255 * strength;
      const dy = (at(px, y + 1) - at(px, y - 1)) / 255 * strength;
      let nx = -dx, ny = -dy, nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const o = (y * w + px) * 4;
      out.data[o] = (nx * inv * 0.5 + 0.5) * 255;
      out.data[o + 1] = (ny * inv * 0.5 + 0.5) * 255;
      out.data[o + 2] = (nz * inv * 0.5 + 0.5) * 255;
      out.data[o + 3] = 255;
    }
  }
  x.putImageData(out, 0, 0);
  return c;
}

function tyreTexture(canvas, colorSpace) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.colorSpace = colorSpace;
  t.anisotropy = 8;
  return t;
}

/**
 * Albedo + normal + ORM for one compound.
 *   u = around the circumference (1 wrap)
 *   v = across the profile, 0 inner bead .. 1 outer bead
 */
function tyreMaps(compound) {
  return assets.get(`wheels/tyremaps/${compound}`, () => {
    const W = 2048, H = 1024;
    const Y = (v) => (1 - v) * H;
    const wet = WET_COMPOUNDS.has(compound);
    const bandInk = '#' + bandColour(compound).getHexString();
    const rng = makeRng(hashSeed(`tyre/${compound}`));

    // --- albedo -----------------------------------------------------------
    const { c: al, x } = canvas2d(W, H);
    x.fillStyle = '#111114';
    x.fillRect(0, 0, W, H);

    // Sidewalls are a touch bluer and glossier than the scrubbed crown.
    const side = x.createLinearGradient(0, 0, 0, H);
    side.addColorStop(0.00, '#141519');
    side.addColorStop(1 - V_TREAD_OUT, '#0f1013');
    side.addColorStop(1 - V_TREAD_IN, '#0f1013');
    side.addColorStop(1.00, '#141519');
    x.fillStyle = side;
    x.fillRect(0, 0, W, H);

    // Scrubbed tread band: rubber that has been worked is lighter and browner.
    const crown = x.createLinearGradient(0, Y(V_TREAD_OUT), 0, Y(V_TREAD_IN));
    crown.addColorStop(0.00, '#0b0b0c');
    crown.addColorStop(0.14, '#1b1a18');
    crown.addColorStop(0.50, '#211f1c');
    crown.addColorStop(0.86, '#1b1a18');
    crown.addColorStop(1.00, '#0b0b0c');
    x.fillStyle = crown;
    x.fillRect(0, Y(V_TREAD_OUT), W, Y(V_TREAD_IN) - Y(V_TREAD_OUT));

    // Circumferential scrub streaks across the crown.
    for (let i = 0; i < 420; i++) {
      const v = V_TREAD_IN + rng() * (V_TREAD_OUT - V_TREAD_IN);
      const x0 = rng() * W, len = 60 + rng() * 420;
      x.globalAlpha = 0.05 + rng() * 0.09;
      x.strokeStyle = rng() > 0.4 ? '#4a463c' : '#0a0a0b';
      x.lineWidth = 1 + rng() * 3;
      x.beginPath();
      x.moveTo(x0, Y(v));
      x.lineTo(x0 + len, Y(v) + (rng() - 0.5) * 6);
      x.stroke();
    }
    x.globalAlpha = 1;

    // Compound colour band on both sidewalls (baked here, and repeated as real
    // geometry by buildBandGeometry so it catches a specular highlight).
    for (const [a, b, flip] of [[V_BAND_A, V_BAND_B, 1], [1 - V_BAND_B, 1 - V_BAND_A, -1]]) {
      const g = x.createLinearGradient(0, Y(b), 0, Y(a));
      g.addColorStop(0, '#00000000');
      x.fillStyle = bandInk;
      x.fillRect(0, Y(b), W, Y(a) - Y(b));
      void g; void flip;
    }

    // Lettering. v = 1 is the OUTER bead, so the outer sidewall is drawn
    // upright and the inner one mirrored.
    const REPEATS = 4;
    for (let i = 0; i < REPEATS; i++) {
      const cx = (i + 0.35) * (W / REPEATS);
      for (const [vBrand, vBand, flip] of [
        [V_BRAND, (V_BAND_A + V_BAND_B) / 2, 1],
        [1 - V_BRAND, 1 - (V_BAND_A + V_BAND_B) / 2, -1],
      ]) {
        x.save();
        x.translate(cx, Y(vBrand));
        x.scale(1, flip);
        x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillStyle = '#c2c2c2';
        x.letterSpacing = `${Math.round(W * 0.006)}px`;
        x.font = `900 ${Math.round(H * 0.038)}px Helvetica, Arial, sans-serif`;
        x.fillText('APEX', 0, 0);
        x.restore();

        x.save();
        x.translate(cx + W / (REPEATS * 2), Y(vBand));
        x.scale(1, flip);
        x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillStyle = compound === 'hard' ? '#101010' : '#f2f2f2';
        x.letterSpacing = `${Math.round(W * 0.003)}px`;
        x.font = `800 ${Math.round(H * 0.022)}px Helvetica, Arial, sans-serif`;
        x.fillText(`${compound.toUpperCase()}`, 0, 0);
        x.restore();
      }
    }

    // Wet compounds: dark grooves cut through the crown.
    if (wet) {
      x.strokeStyle = '#050506';
      x.lineWidth = H * (compound === 'wet' ? 0.026 : 0.017);
      x.lineCap = 'round';
      const lanes = compound === 'wet' ? 4 : 3;
      for (let i = 0; i < lanes; i++) {
        const v = V_TREAD_IN + (i + 0.5) / lanes * (V_TREAD_OUT - V_TREAD_IN);
        x.beginPath();
        for (let px = 0; px <= W; px += 8) {
          const y = Y(v) + Math.sin((px / W) * Math.PI * 2 * 9) * H * 0.018;
          px === 0 ? x.moveTo(px, y) : x.lineTo(px, y);
        }
        x.stroke();
      }
    }

    tileFill(x, grainTile(`tyregrain/${compound}`, 0.60), W, H, 0.26, 1.0);

    // --- height -> normal --------------------------------------------------
    const { c: hc, x: hx } = canvas2d(W, H);
    hx.fillStyle = '#808080';
    hx.fillRect(0, 0, W, H);

    // Moulded circumferential ribs on the sidewalls.
    for (let i = 0; i < 26; i++) {
      const v = 0.66 + (i / 26) * 0.33;
      for (const vv of [v, 1 - v]) {
        hx.strokeStyle = i % 2 ? '#8e8e8e' : '#727272';
        hx.lineWidth = H * 0.0035;
        hx.beginPath(); hx.moveTo(0, Y(vv)); hx.lineTo(W, Y(vv)); hx.stroke();
      }
    }
    // Band edge is a moulded step.
    for (const [a, b] of [[V_BAND_A, V_BAND_B], [1 - V_BAND_B, 1 - V_BAND_A]]) {
      hx.fillStyle = '#8c8c8c';
      hx.fillRect(0, Y(b), W, Y(a) - Y(b));
    }
    // Raised lettering.
    for (let i = 0; i < REPEATS; i++) {
      const cx = (i + 0.35) * (W / REPEATS);
      for (const [vBrand, vBand, flip] of [
        [V_BRAND, (V_BAND_A + V_BAND_B) / 2, 1],
        [1 - V_BRAND, 1 - (V_BAND_A + V_BAND_B) / 2, -1],
      ]) {
        hx.save();
        hx.translate(cx, Y(vBrand)); hx.scale(1, flip);
        hx.textAlign = 'center'; hx.textBaseline = 'middle';
        hx.fillStyle = '#e2e2e2';
        hx.letterSpacing = `${Math.round(W * 0.006)}px`;
        hx.font = `900 ${Math.round(H * 0.038)}px Helvetica, Arial, sans-serif`;
        hx.fillText('APEX', 0, 0);
        hx.restore();
        hx.save();
        hx.translate(cx + W / (REPEATS * 2), Y(vBand)); hx.scale(1, flip);
        hx.textAlign = 'center'; hx.textBaseline = 'middle';
        hx.fillStyle = '#d0d0d0';
        hx.letterSpacing = `${Math.round(W * 0.003)}px`;
        hx.font = `800 ${Math.round(H * 0.022)}px Helvetica, Arial, sans-serif`;
        hx.fillText(`${compound.toUpperCase()}`, 0, 0);
        hx.restore();
      }
    }
    if (wet) {
      hx.strokeStyle = '#2a2a2a';
      hx.lineWidth = H * (compound === 'wet' ? 0.026 : 0.017);
      hx.lineCap = 'round';
      const lanes = compound === 'wet' ? 4 : 3;
      for (let i = 0; i < lanes; i++) {
        const v = V_TREAD_IN + (i + 0.5) / lanes * (V_TREAD_OUT - V_TREAD_IN);
        hx.beginPath();
        for (let px = 0; px <= W; px += 8) {
          const y = Y(v) + Math.sin((px / W) * Math.PI * 2 * 9) * H * 0.018;
          px === 0 ? hx.moveTo(px, y) : hx.lineTo(px, y);
        }
        hx.stroke();
      }
    }
    tileFill(hx, grainTile(`tyrebump/${compound}`, 1.0), W, H, 0.52, 1.0);

    // --- ORM ---------------------------------------------------------------
    const { c: oc, x: ox } = canvas2d(512, 256);
    const OY = (v) => (1 - v) * 256;
    ox.fillStyle = '#ffb300';   // AO 1, rough 0.70, metal 0
    ox.fillRect(0, 0, 512, 256);
    const rg = ox.createLinearGradient(0, OY(V_TREAD_OUT), 0, OY(V_TREAD_IN));
    rg.addColorStop(0, '#ffb300');
    rg.addColorStop(0.5, '#ffea00');   // crown is matte, scrubbed
    rg.addColorStop(1, '#ffb300');
    ox.fillStyle = rg;
    ox.fillRect(0, OY(V_TREAD_OUT), 512, OY(V_TREAD_IN) - OY(V_TREAD_OUT));
    // The moulded band is glossier than the carcass.
    for (const [a, b] of [[V_BAND_A, V_BAND_B], [1 - V_BAND_B, 1 - V_BAND_A]]) {
      ox.fillStyle = '#f08000';
      ox.fillRect(0, OY(b), 512, OY(a) - OY(b));
    }
    // Bead shadow.
    for (const [a, b] of [[0.0, 0.06], [0.94, 1.0]]) {
      ox.fillStyle = '#90b000';
      ox.fillRect(0, OY(b), 512, OY(a) - OY(b));
    }

    return {
      map: tyreTexture(al, THREE.SRGBColorSpace),
      normalMap: tyreTexture(heightToNormal(hc, 5.0), THREE.NoColorSpace),
      ormMap: tyreTexture(oc, THREE.NoColorSpace),
    };
  });
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/**
 * Lathed tyre carcass. Axis is +X after the rotation.
 * `grooved` cuts real tread blocks into the crown for the wet compounds.
 */
function buildTyreGeometry(halfWidth, grooved) {
  const segs = grooved ? 176 : 96;
  const pts = PROFILE.map(([r, a]) => new THREE.Vector2(r, a * halfWidth));
  const g = new THREE.LatheGeometry(pts, segs);

  if (grooved) {
    // Radial grooves + circumferential lanes, displaced into the crown only.
    const pos = g.attributes.position;
    const uv = g.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const v = uv.getY(i);
      if (v < V_TREAD_IN - 0.02 || v > V_TREAD_OUT + 0.02) continue;
      const u = uv.getX(i);
      const t = (v - V_TREAD_IN) / (V_TREAD_OUT - V_TREAD_IN);
      const lane = Math.abs(Math.sin((t * 3.5 + 0.25) * Math.PI));
      const block = Math.abs(Math.sin((u * 13 + t * 1.8) * Math.PI));
      const cut = Math.min(lane, block);
      if (cut > 0.32) continue;
      const depth = 0.0085 * (1 - cut / 0.32);
      const y = pos.getY(i), z = pos.getZ(i);
      const r = Math.hypot(y, z) || 1;
      pos.setY(i, y * (1 - depth / r));
      pos.setZ(i, z * (1 - depth / r));
    }
    pos.needsUpdate = true;
  }

  g.rotateZ(-Math.PI / 2);   // lathe axis Y -> car-local X
  g.computeVertexNormals();
  return g;
}

/** Mirror a tyre geometry's u so the moulded lettering reads on the far side. */
function mirrorU(geo) {
  const g = geo.clone();
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, 1 - uv.getX(i));
  uv.needsUpdate = true;
  return g;
}

/** Thin proud ring following the sidewall, carrying the compound colour. */
function buildBandGeometry(halfWidth) {
  const pts = [];
  const N = 7;
  for (let i = 0; i < N; i++) {
    const v = lerp(V_BAND_A - 0.004, V_BAND_B + 0.004, i / (N - 1));
    const [r, aF] = profileAtV(v);
    const [r1, aF1] = profileAtV(Math.min(1, v + 0.01));
    const [r0, aF0] = profileAtV(Math.max(0, v - 0.01));
    const dr = r1 - r0, da = (aF1 - aF0) * halfWidth;
    const len = Math.hypot(dr, da) || 1;
    // outward surface normal of the profile curve
    const nr = da / len, na = -dr / len;
    pts.push(new THREE.Vector2(r + nr * 0.0018, aF * halfWidth + na * 0.0018));
  }
  const g = new THREE.LatheGeometry(pts, 96);
  g.rotateZ(-Math.PI / 2);
  g.computeVertexNormals();
  return g;
}

/** Explicit polygon ring — avoids Path.absarc's shared `curveSegments`. */
function circlePoly(r, n, cx = 0, cy = 0, cw = false) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (cw ? -1 : 1) * (i / n) * Math.PI * 2;
    pts.push(new THREE.Vector2(cx + Math.cos(a) * r, cy + Math.sin(a) * r));
  }
  return pts;
}

/** Swept turbine-blade slot: the angle marches with radius so it reads as a fan. */
function bladeSlot(r0, r1, aMid, halfW, twist, seg = 8) {
  const pts = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg, r = lerp(r0, r1, t), a = aMid + twist * t + halfW;
    pts.push(new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r));
  }
  for (let i = seg; i >= 0; i--) {
    const t = i / seg, r = lerp(r0, r1, t), a = aMid + twist * t - halfW;
    pts.push(new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r));
  }
  return pts;
}

/** Outboard face of the rim barrel: where the aero cover sits. */
const coverPlaneX = (halfWidth) => halfWidth * 0.80;

/** Rim barrel: the structural wheel, bead flanges seated on the tyre profile. */
function buildRimBarrelGeometry(halfWidth) {
  const parts = [];
  const w = halfWidth * HALF_PROFILE[0][1] * -1;   // bead seat, 0.93 * halfWidth

  const barrel = new THREE.CylinderGeometry(RIM_RADIUS - 0.005, RIM_RADIUS - 0.005, w * 2, 48, 1, true);
  barrel.rotateZ(-Math.PI / 2);
  parts.push(barrel);

  // Bead flanges. `+X` is outboard for every wheel (meshes are mirrored).
  for (const s of [1, -1]) {
    const lip = new THREE.TorusGeometry(RIM_RADIUS - 0.006, 0.0125, 8, 48);
    lip.rotateY(Math.PI / 2);
    lip.translate(s * w, 0, 0);
    parts.push(lip);
  }

  // Drive hub the cover bolts to, plus the brake bell.
  const hub = new THREE.CylinderGeometry(0.060, 0.052, 0.075, 20);
  hub.rotateZ(-Math.PI / 2);
  hub.translate(coverPlaneX(halfWidth) - 0.030, 0, 0);
  parts.push(hub);
  parts.push(buildBrakeBellGeometry());

  return mergeGeometries(parts);
}

/**
 * The mandated aero wheel cover: a shallow dished disc with turbine slots and
 * a rolled outer lip. The slots are what let the glowing disc read from
 * outboard, which is the whole reason the brakes are worth modelling.
 */
function buildWheelCoverGeometry(halfWidth) {
  const outer = RIM_RADIUS - 0.010;
  const shape = new THREE.Shape(circlePoly(outer, 72));
  shape.holes.push(new THREE.Path(circlePoly(0.049, 24, 0, 0, true)));

  // Twelve swept turbine openings. Wide enough that the disc, caliper and duct
  // vanes are legible through them — otherwise there is no point modelling
  // them — but narrow enough to still read as a modern aero cover.
  const SLOTS = 12;
  const pitch = (Math.PI * 2) / SLOTS;
  for (let i = 0; i < SLOTS; i++) {
    shape.holes.push(new THREE.Path(bladeSlot(0.072, 0.190, i * pitch, 0.185, 0.26)));
  }

  const g = new THREE.ExtrudeGeometry(shape, {
    depth: 0.011, bevelEnabled: true, bevelThickness: 0.0026,
    bevelSize: 0.0026, bevelSegments: 1, curveSegments: 2,
  });
  g.rotateY(Math.PI / 2);          // extrude +Z -> +X (outboard)
  g.translate(coverPlaneX(halfWidth), 0, 0);

  // Spoke fillets: each remaining web thickens towards the hub so the cover
  // reads as a machined part rather than a laser-cut plate.
  const parts = [g];
  for (let i = 0; i < SLOTS; i++) {
    const a = i * pitch + pitch / 2 + 0.13;
    const rib = new THREE.BoxGeometry(0.010, 0.120, 0.012);
    rib.translate(0, 0.132, 0);
    rib.rotateX(a);
    rib.translate(coverPlaneX(halfWidth) - 0.005, 0, 0);
    parts.push(rib);
  }

  return mergeGeometries(parts);
}

/**
 * Team-coloured wheel furniture: the rolled outer ring of the aero cover plus
 * the centre-lock nut, recessed so nothing sits proud of the sidewall.
 */
function buildWheelNutGeometry(halfWidth) {
  const parts = [];
  const x0 = coverPlaneX(halfWidth) - 0.004;

  const ring = new THREE.TorusGeometry(RIM_RADIUS - 0.013, 0.0085, 8, 64);
  ring.rotateY(Math.PI / 2);
  ring.translate(x0 + 0.017, 0, 0);
  parts.push(ring);

  // Retaining bolts around the cover boss.
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.26;
    const b = new THREE.CylinderGeometry(0.0068, 0.0068, 0.008, 6);
    b.rotateZ(-Math.PI / 2);
    b.translate(x0 + 0.012, Math.cos(a) * 0.062, Math.sin(a) * 0.062);
    parts.push(b);
  }
  const collar = new THREE.CylinderGeometry(0.048, 0.052, 0.018, 24);
  collar.rotateZ(-Math.PI / 2);
  collar.translate(x0, 0, 0);
  parts.push(collar);
  const nut = new THREE.CylinderGeometry(0.036, 0.040, 0.030, 6);
  nut.rotateZ(-Math.PI / 2);
  nut.translate(x0 + 0.022, 0, 0);
  parts.push(nut);
  const cap = new THREE.CylinderGeometry(0.014, 0.030, 0.014, 6);
  cap.rotateZ(-Math.PI / 2);
  cap.translate(x0 + 0.043, 0, 0);
  parts.push(cap);
  return mergeGeometries(parts);
}

/**
 * Carbon-carbon brake disc: a drilled annulus (real through-holes so the heat
 * glow reads through the wheel-cover slots) plus the mounting bell.
 */
function buildBrakeDiscGeometry(high) {
  const rOuter = 0.1625, rInner = 0.0980, thick = 0.032;
  const parts = [];

  const shape = new THREE.Shape(circlePoly(rOuter, 84));
  shape.holes.push(new THREE.Path(circlePoly(rInner, 40, 0, 0, true)));

  if (high) {
    // Two staggered rings of cooling drillings.
    for (const [radius, count, phase] of [[0.1150, 40, 0], [0.1420, 48, 0.5]]) {
      for (let i = 0; i < count; i++) {
        const a = ((i + phase) / count) * Math.PI * 2;
        shape.holes.push(new THREE.Path(
          circlePoly(0.0058, 7, Math.cos(a) * radius, Math.sin(a) * radius, true)
        ));
      }
    }
  }

  const disc = new THREE.ExtrudeGeometry(shape, { depth: thick, bevelEnabled: false });
  disc.translate(0, 0, -thick / 2);
  disc.rotateY(Math.PI / 2);
  parts.push(disc);

  return mergeGeometries(parts);
}

/**
 * The top-hat the disc hangs off. Kept OUT of the disc mesh: only the friction
 * band glows, and a bell that glowed with it would kill the effect.
 */
function buildBrakeBellGeometry() {
  const parts = [];
  const bell = new THREE.CylinderGeometry(0.058, 0.066, 0.060, 20, 1, true);
  bell.rotateZ(-Math.PI / 2);
  bell.translate(-0.030, 0, 0);
  parts.push(bell);
  const web = new THREE.RingGeometry(0.062, 0.101, 24, 1);
  web.rotateY(Math.PI / 2);
  parts.push(web);
  // Drive pegs into the disc's inner diameter.
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const peg = new THREE.BoxGeometry(0.030, 0.018, 0.014);
    peg.translate(0, 0.104, 0);
    peg.rotateX(a);
    parts.push(peg);
  }
  return mergeGeometries(parts);
}

/** Six-piston monobloc caliper, clamped over the top-rear of the disc. */
function buildCaliperGeometry(side) {
  const parts = [];
  const R = 0.170;
  const body = new THREE.BoxGeometry(0.086, 0.130, 0.058);
  body.translate(0, R, -0.036);
  parts.push(body);
  const bridge = new THREE.BoxGeometry(0.068, 0.130, 0.052);
  bridge.translate(0, R, 0.038);
  parts.push(bridge);
  const spine = new THREE.BoxGeometry(0.060, 0.046, 0.140);
  spine.translate(0, R + 0.046, 0);
  parts.push(spine);
  // Piston bosses.
  for (let i = 0; i < 3; i++) {
    for (const s of [-1, 1]) {
      const p = new THREE.CylinderGeometry(0.019, 0.019, 0.018, 12);
      p.rotateZ(Math.PI / 2);
      p.translate(s * 0.048, R - 0.004, -0.038 + i * 0.038);
      parts.push(p);
    }
  }
  // Brake line union.
  const line = new THREE.CylinderGeometry(0.006, 0.006, 0.060, 8);
  line.rotateX(Math.PI / 2);
  line.translate(0, R + 0.056, -0.046);
  parts.push(line);

  const g = mergeGeometries(parts);
  g.translate(side * 0.010, 0, 0);
  return g;
}

/** Machined upright: hub carrier with top/bottom clevises and a steering arm. */
function buildUprightGeometry(front) {
  const parts = [];
  const main = new THREE.CylinderGeometry(0.058, 0.058, 0.072, 16);
  main.rotateZ(Math.PI / 2);
  parts.push(main);

  const web = new THREE.BoxGeometry(0.048, 0.250, 0.070);
  parts.push(web);

  for (const s of [1, -1]) {
    const clevis = new THREE.BoxGeometry(0.062, 0.058, 0.086);
    clevis.translate(0, s * 0.132, 0);
    parts.push(clevis);
    const pin = new THREE.CylinderGeometry(0.011, 0.011, 0.080, 10);
    pin.rotateX(Math.PI / 2);
    pin.translate(0, s * 0.132, 0);
    parts.push(pin);
  }

  // Steering / toe-link arm.
  const arm = new THREE.BoxGeometry(0.040, 0.048, 0.075);
  arm.translate(0, -0.030, front ? -0.090 : 0.090);
  parts.push(arm);

  return mergeGeometries(parts);
}

/**
 * Brake drum assembly: the inboard fairing that ducts air over the disc, the
 * outer fence that seals the wake, an inlet scoop and the internal vanes.
 */
function buildBrakeDuctGeometry(side, front, high, halfWidth) {
  const parts = [];
  const out = side;                       // +1 towards the outside of the car
  const inner = -out * (halfWidth * 0.86);  // inboard face of the wheel
  // The drum wraps the disc from the top-rear round to the bottom-front, so
  // the disc, caliper and upright still read through the open mouth.
  const T0 = Math.PI * 0.22, TL = Math.PI * 1.30;

  const drum = new THREE.CylinderGeometry(0.194, 0.194, 0.150, 32, 1, true, T0, TL);
  drum.rotateZ(-Math.PI / 2);
  drum.translate(-out * 0.020, 0, 0);
  parts.push(drum);

  const backFace = new THREE.RingGeometry(0.062, 0.194, 32, 1, T0, TL);
  backFace.rotateY(-out * Math.PI / 2);
  backFace.translate(-out * 0.095, 0, 0);
  parts.push(backFace);

  // Inboard fence plate — the visible carbon "cake tin" behind the wheel.
  const fence = new THREE.BoxGeometry(0.011, 0.300, 0.330);
  fence.translate(inner - out * 0.012, -0.010, front ? -0.015 : 0.015);
  parts.push(fence);

  // Inlet scoop facing into the airflow.
  const scoop = new THREE.BoxGeometry(0.078, 0.130, 0.110);
  scoop.translate(-out * 0.030, -0.060, front ? -0.180 : 0.180);
  parts.push(scoop);
  const lipTop = new THREE.BoxGeometry(0.086, 0.011, 0.060);
  lipTop.translate(-out * 0.030, 0.008, front ? -0.222 : 0.222);
  parts.push(lipTop);
  const throat = new THREE.BoxGeometry(0.070, 0.090, 0.120);
  throat.translate(-out * 0.030, -0.090, front ? -0.090 : 0.090);
  parts.push(throat);

  if (high) {
    // Internal turning vanes, visible through the drum mouth.
    for (let i = 0; i < 6; i++) {
      const a = T0 + TL * ((i + 0.5) / 6);
      const v = new THREE.BoxGeometry(0.110, 0.055, 0.007);
      v.translate(0, 0.162, 0);
      v.rotateX(a + Math.PI / 2);
      v.rotateY(out * 0.20);
      v.translate(-out * 0.028, 0, 0);
      parts.push(v);
    }
    // Louvres on the inboard fence.
    for (let i = 0; i < 4; i++) {
      const w = new THREE.BoxGeometry(0.048, 0.007, 0.075);
      w.translate(0, -0.075 + i * 0.055, front ? -0.075 : 0.075);
      w.rotateZ(out * 0.14);
      w.translate(inner - out * 0.040, 0, 0);
      parts.push(w);
    }
  }

  return mergeGeometries(parts);
}

/**
 * A unit-length aerofoil-section suspension member along +Y, chord along +Z.
 * Real F1 wishbones are teardrop fairings, not tubes — this is most of the
 * reason the linkage reads as a racing car rather than a toy.
 */
function buildAeroLinkGeometry(chord, thick) {
  const N = 9;
  const ring = [];
  const yt = (u) => thick * (1.4845 * Math.sqrt(u) - 0.63 * u - 1.758 * u * u + 1.4215 * u ** 3 - 0.5075 * u ** 4);
  for (let i = 0; i < N; i++) {
    const u = 0.5 - 0.5 * Math.cos((i / (N - 1)) * Math.PI);
    ring.push([yt(u), (u - 0.34) * chord]);
  }
  for (let i = N - 2; i >= 1; i--) {
    const u = 0.5 - 0.5 * Math.cos((i / (N - 1)) * Math.PI);
    ring.push([-yt(u), (u - 0.34) * chord]);
  }

  const M = ring.length;
  const pos = [], uv = [], idx = [];
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < M; i++) {
      pos.push(ring[i][0], r, ring[i][1]);
      uv.push(i / M, r);
    }
  }
  for (let i = 0; i < M; i++) {
    const a = i, b = (i + 1) % M, c = M + i, d = M + ((i + 1) % M);
    idx.push(a, c, b, b, c, d);
  }
  // Caps.
  const base = pos.length / 3;
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < M; i++) { pos.push(ring[i][0], r, ring[i][1]); uv.push(0.5, 0.5); }
  }
  for (let r = 0; r < 2; r++) {
    const o = base + r * M;
    for (let i = 1; i < M - 1; i++) {
      if (r === 0) idx.push(o, o + i + 1, o + i);
      else idx.push(o, o + i, o + i + 1);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Irregular rubber marble picked up off-line, instanced around the shoulder. */
function buildMarbleGeometry() {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const rng = makeRng(hashSeed('wheels/marble'));
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const k = 0.72 + rng() * 0.55;
    pos.setXYZ(i, pos.getX(i) * k, pos.getY(i) * k * 0.8, pos.getZ(i) * k);
  }
  g.computeVertexNormals();
  return g;
}

/** Angularly averaged rim, used as a cheap rotation-blur overlay. */
function blurTexture() {
  return assets.texture('wheels/blur', () => {
    const N = 256, R = N / 2;
    const { c, x } = canvas2d(N, N);
    x.clearRect(0, 0, N, N);
    const rings = [
      [0.00, 0.20, 'rgba(150,152,158,0.00)'],
      [0.20, 0.30, 'rgba(120,122,130,0.55)'],
      [0.30, 0.36, 'rgba(60,62,68,0.75)'],
      [0.36, 0.76, 'rgba(96,98,106,0.62)'],
      [0.76, 0.92, 'rgba(150,153,160,0.80)'],
      [0.92, 0.99, 'rgba(190,193,200,0.92)'],
    ];
    for (const [a, b, col] of rings) {
      x.fillStyle = col;
      x.beginPath();
      x.arc(R, R, b * R, 0, Math.PI * 2);
      x.arc(R, R, a * R, 0, Math.PI * 2, true);
      x.fill();
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  });
}

// ---------------------------------------------------------------------------
// Blackbody ramp for the carbon discs
// ---------------------------------------------------------------------------

/** [t, linear r, g, b, emissiveIntensity] — dull red -> orange -> white hot. */
const HEAT_RAMP = [
  [0.00, 0.00, 0.00, 0.00, 0.0],
  [0.26, 0.35, 0.02, 0.005, 0.30],
  [0.46, 1.00, 0.07, 0.010, 1.10],
  [0.66, 1.00, 0.26, 0.035, 2.90],
  [0.86, 1.00, 0.55, 0.150, 5.60],
  [1.00, 1.00, 0.82, 0.560, 9.50],
];

function applyHeat(material, t01) {
  const t = clamp(t01, 0, 1);
  let i = 0;
  while (i < HEAT_RAMP.length - 2 && t > HEAT_RAMP[i + 1][0]) i++;
  const a = HEAT_RAMP[i], b = HEAT_RAMP[i + 1];
  const k = (t - a[0]) / (b[0] - a[0] || 1);
  material.emissive.setRGB(
    lerp(a[1], b[1], k), lerp(a[2], b[2], k), lerp(a[3], b[3], k),
    THREE.LinearSRGBColorSpace
  );
  material.emissiveIntensity = lerp(a[4], b[4], k);
  // Hot carbon also loses its matte look as the surface glazes.
  material.roughness = 0.62 - t * 0.20;
}

// ---------------------------------------------------------------------------
// Link orientation
// ---------------------------------------------------------------------------

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _side = new THREE.Vector3();
const _chord = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _flow = new THREE.Vector3(0, 0, -1);   // car-local airflow direction

/**
 * Place a unit link between two points with its aerofoil chord aligned to the
 * airflow (car -Z) rather than an arbitrary roll.
 */
function orientLink(mesh, from, to) {
  _dir.subVectors(to, from);
  const len = _dir.length() || 1e-4;
  _dir.divideScalar(len);
  _chord.copy(_flow).addScaledVector(_dir, -_flow.dot(_dir));
  if (_chord.lengthSq() < 1e-6) _chord.set(1, 0, 0).addScaledVector(_dir, -_dir.x);
  _chord.normalize();
  _side.crossVectors(_dir, _chord).normalize();
  _m.makeBasis(_side, _dir, _chord);
  mesh.position.copy(from);
  mesh.quaternion.setFromRotationMatrix(_m);
  mesh.scale.set(1, len, 1);
}

// ---------------------------------------------------------------------------

export class WheelSet {
  constructor(materials, opts) {
    this.materials = materials;
    this.opts = opts;
    this.group = new THREE.Group();
    this.group.name = 'Wheels';
    this.wheels = [];
    this.compound = 'soft';
    this.steerAngle = 0;
    this.blur = 0;
    this.pickup = 0.30;
    this.high = (opts.detail ?? 'high') === 'high';

    const high = this.high;
    const maps = tyreMaps(this.compound);

    const geoKey = (n) => `wheels/${n}`;
    const tyreGeo = {
      front: assets.geometry(geoKey(`tyre/${TYRE_HALF_WIDTH_FRONT}/slick`), () => buildTyreGeometry(TYRE_HALF_WIDTH_FRONT, false)),
      rear: assets.geometry(geoKey(`tyre/${TYRE_HALF_WIDTH_REAR}/slick`), () => buildTyreGeometry(TYRE_HALF_WIDTH_REAR, false)),
    };
    tyreGeo.frontM = assets.geometry(geoKey(`tyre/${TYRE_HALF_WIDTH_FRONT}/slick/m`), () => mirrorU(tyreGeo.front));
    tyreGeo.rearM = assets.geometry(geoKey(`tyre/${TYRE_HALF_WIDTH_REAR}/slick/m`), () => mirrorU(tyreGeo.rear));
    this._tyreGeo = tyreGeo;

    const marbleGeo = assets.geometry(geoKey('marble'), buildMarbleGeometry);

    // Per-corner tyre materials: each carries its own spin/squash/heat state.
    this.tyreMaterials = [];
    this.discMaterials = [];

    const corners = [
      { front: true, side: -1, z: opts.frontZ, track: opts.frontTrack },
      { front: true, side: 1, z: opts.frontZ, track: opts.frontTrack },
      { front: false, side: -1, z: opts.rearZ, track: opts.rearTrack },
      { front: false, side: 1, z: opts.rearZ, track: opts.rearTrack },
    ];

    for (const c of corners) {
      const hw = c.front ? TYRE_HALF_WIDTH_FRONT : TYRE_HALF_WIDTH_REAR;
      const hubX = c.side * c.track / 2;
      const travelPivot = new THREE.Group();
      travelPivot.position.set(hubX, TYRE_RADIUS - TYRE_SQUASH_STATIC, c.z);
      const steerPivot = new THREE.Group();
      const spinGroup = new THREE.Group();
      travelPivot.add(steerPivot);
      steerPivot.add(spinGroup);
      this.group.add(travelPivot);

      // --- tyre ----------------------------------------------------------
      const tyreMat = this._makeTyreMaterial(maps, hw);
      this.tyreMaterials.push(tyreMat);
      const tyre = new THREE.Mesh(c.side > 0 ? tyreGeo[c.front ? 'front' : 'rear'] : tyreGeo[c.front ? 'frontM' : 'rearM'], tyreMat);
      tyre.scale.x = c.side;      // v = 1 (the lettered bead) always faces out
      tyre.castShadow = true;
      tyre.receiveShadow = true;
      spinGroup.add(tyre);

      const bandMat = this._bandMaterial();
      const band = new THREE.Mesh(assets.geometry(geoKey(`band/${hw}`), () => buildBandGeometry(hw)), bandMat);
      band.scale.x = c.side;
      spinGroup.add(band);

      // SHADOW BUDGET. Everything from here to the brake duct lives INSIDE the
      // tyre or immediately behind it, so its shadow is entirely contained in the
      // tyre's own. With four cascades and twenty cars each of these cost four
      // extra draw calls per frame for a silhouette nobody can see: the wheels
      // alone were ~1900 of the ~3600 calls in the `front` frame. The tyre casts,
      // the rest do not.
      // --- rim -----------------------------------------------------------
      if (high) {
        const barrel = new THREE.Mesh(assets.geometry(geoKey(`barrel/${hw}`), () => buildRimBarrelGeometry(hw)), materials.darkMetal);
        barrel.scale.x = c.side;
        spinGroup.add(barrel);

        const cover = new THREE.Mesh(assets.geometry(geoKey(`cover/${hw}`), () => buildWheelCoverGeometry(hw)), this._coverMaterial());
        cover.scale.x = c.side;
        spinGroup.add(cover);

        const nut = new THREE.Mesh(assets.geometry(geoKey(`nut/${hw}`), () => buildWheelNutGeometry(hw)), materials.titanium);
        nut.scale.x = c.side;
        spinGroup.add(nut);
      } else {
        const rim = new THREE.Mesh(assets.geometry(geoKey(`rimLow/${hw}`), () => mergeGeometries([
          buildRimBarrelGeometry(hw), buildWheelCoverGeometry(hw), buildWheelNutGeometry(hw),
        ])), materials.darkMetal);
        rim.scale.x = c.side;
        spinGroup.add(rim);
      }

      // --- brakes --------------------------------------------------------
      const discMat = materials.brakeDisc.clone();
      // Carbon-carbon is a pale, slightly iridescent grey once bedded in — a
      // near-black disc simply disappears behind the wheel cover.
      discMat.color = new THREE.Color(0x585450);
      discMat.roughness = 0.62;
      discMat.metalness = 0.22;
      discMat.envMapIntensity = 1.3;
      this.discMaterials.push(discMat);
      const disc = new THREE.Mesh(assets.geometry(geoKey(`disc/${high ? 'hi' : 'lo'}`), () => buildBrakeDiscGeometry(high)), discMat);
      disc.scale.x = c.side;
      spinGroup.add(disc);

      // --- upright / caliper / duct (steer but do not spin) --------------
      const upright = new THREE.Mesh(
        assets.geometry(geoKey(`upright/${c.front}`), () => buildUprightGeometry(c.front)),
        materials.titanium
      );
      upright.position.x = -c.side * 0.055;
      steerPivot.add(upright);

      const caliper = new THREE.Mesh(
        assets.geometry(geoKey(`caliper/${c.side}`), () => buildCaliperGeometry(c.side)),
        materials.caliper
      );
      steerPivot.add(caliper);

      const duct = new THREE.Mesh(
        assets.geometry(geoKey(`duct/${c.side}/${c.front}/${high}`), () => buildBrakeDuctGeometry(c.side, c.front, high, hw)),
        materials.brakeDuct
      );
      steerPivot.add(duct);

      // --- marbles + rotation blur (player detail only) -------------------
      let marbles = null, blurPlane = null;
      if (high) {
        const MARBLES = 34;
        marbles = new THREE.InstancedMesh(marbleGeo, this._marbleMaterial(), MARBLES);
        marbles.frustumCulled = false;
        const rng = makeRng(hashSeed(`marbles/${c.front}/${c.side}`));
        marbles.userData.slots = [];
        for (let i = 0; i < MARBLES; i++) {
          const a = rng() * Math.PI * 2;
          const v = rng() > 0.5 ? V_TREAD_OUT + 0.015 + rng() * 0.085 : V_TREAD_IN - 0.015 - rng() * 0.085;
          const [r, aF] = profileAtV(v);
          marbles.userData.slots.push({
            x: aF * hw * 1.02, y: Math.cos(a) * (r + 0.004), z: Math.sin(a) * (r + 0.004),
            s: 0.008 + rng() * 0.014,
          });
        }
        spinGroup.add(marbles);

        blurPlane = new THREE.Mesh(
          assets.geometry(geoKey('blurPlane'), () => new THREE.PlaneGeometry(RIM_RADIUS * 2, RIM_RADIUS * 2)),
          this._blurMaterial()
        );
        blurPlane.rotation.y = Math.PI / 2;
        blurPlane.position.x = c.side * (coverPlaneX(hw) + 0.026);
        blurPlane.visible = false;
        steerPivot.add(blurPlane);
      }

      // --- suspension linkage --------------------------------------------
      const links = this._cornerLinks(c, hubX);
      let linkMeshes = null;
      if (high) {
        const linkGeo = (chord, thick) => assets.geometry(geoKey(`link/${chord}/${thick}`), () => buildAeroLinkGeometry(chord, thick));
        linkMeshes = links.map((l) => {
          // SUSPENSION LINKS ARE CARBON, NOT BARE METAL. `titanium` is a
          // roughness-0.9 metal tinted 0x9a9188; on a 60 mm aerofoil under a
          // bright sky IBL it integrates to a pale warm grey and the wishbones,
          // track rod and pushrod read as wooden dowels bolted to the car — the
          // one detail that made every close shot look like a toy. On a real car
          // every one of these is a carbon fairing. `l.bare` is left as the hook
          // for anything that genuinely is exposed metal.
          const m = new THREE.Mesh(linkGeo(l.chord, l.thick), l.bare ? materials.titanium : materials.carbonMatte);
          m.castShadow = true;
          this.group.add(m);
          return m;
        });
      }

      this.wheels.push({
        front: c.front, side: c.side, hubX, z: c.z, halfWidth: hw,
        restY: TYRE_RADIUS - TYRE_SQUASH_STATIC,
        travelPivot, steerPivot, spinGroup, links, linkMeshes,
        tyreMat, discMat, marbles, blurPlane,
        spin: 0, prevSpin: 0, travel: 0, squash: TYRE_SQUASH_STATIC,
      });
    }

    if (!high) this._buildStaticLinkage();

    this.setRubberPickup(this.pickup);
    this.setTyreTemp([85, 85, 85, 85]);
    this.setBrakeGlow(0);
    this._updateLinks();

    // The sim drives brake heat through the shared material bundle
    // (ai/opponents.js -> model.materials.setBrakeHeat). Forward it to the
    // per-corner discs so every corner can glow independently.
    const sharedSetBrakeHeat = materials.setBrakeHeat.bind(materials);
    this._restoreBrakeHeat = () => { materials.setBrakeHeat = sharedSetBrakeHeat; };
    materials.setBrakeHeat = (t) => { sharedSetBrakeHeat(t); this.setBrakeGlow(t); };
  }

  // -- material factories ---------------------------------------------------

  _makeTyreMaterial(maps, halfWidth) {
    const m = new THREE.MeshPhysicalMaterial({
      map: maps.map,
      normalMap: maps.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      aoMap: maps.ormMap,
      roughnessMap: maps.ormMap,
      metalnessMap: maps.ormMap,
      roughness: 1.0,
      metalness: 0.0,
      color: 0xffffff,
      envMapIntensity: 0.85,
      sheen: 0.26,
      sheenRoughness: 0.62,
      sheenColor: new THREE.Color(0x2b2c33),
    });
    m.userData.uniforms = null;
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uSpin = { value: 0 };
      shader.uniforms.uSquash = { value: TYRE_SQUASH_STATIC };
      shader.uniforms.uBulge = { value: 0.055 };
      shader.uniforms.uHalfWidth = { value: halfWidth };
      shader.vertexShader = `
        uniform float uSpin; uniform float uSquash; uniform float uBulge; uniform float uHalfWidth;
      ` + shader.vertexShader.replace('#include <begin_vertex>', `
        vec3 transformed = position;
        {
          float cs = cos(uSpin), sn = sin(uSpin);
          // spin group rotates about local X -> take the vertex to hub space
          float py = transformed.y * cs - transformed.z * sn;
          float pz = transformed.y * sn + transformed.z * cs;
          float R = ${TYRE_RADIUS.toFixed(4)};
          float floorY = -(R - uSquash);
          float contact = 1.0 - smoothstep(-R, -R * 0.62, py);
          if (py < floorY) py = floorY - (floorY - py) * 0.10;
          float sw = smoothstep(0.30, 1.0, abs(transformed.x) / uHalfWidth);
          transformed.x *= 1.0 + uBulge * contact * sw;
          transformed.y = py * cs + pz * sn;
          transformed.z = -py * sn + pz * cs;
        }
      `);
      m.userData.uniforms = shader.uniforms;
    };
    m.customProgramCacheKey = () => 'apex-tyre';
    return m;
  }

  _bandMaterial() {
    if (!this._bandMat) {
      this._bandMat = new THREE.MeshPhysicalMaterial({
        color: bandColour(this.compound),
        roughness: 0.62, metalness: 0.0,
        clearcoat: 0.25, clearcoatRoughness: 0.5,
        envMapIntensity: 0.55,
      });
    }
    return this._bandMat;
  }

  _coverMaterial() {
    if (!this._coverMat) {
      // The shared body carbon is tiled for bodywork UVs; on a 0.4 m disc it
      // reads as crumpled foil. Same weave, calmer normals, gloss lacquer.
      const m = this.materials.carbon.clone();
      m.normalScale = new THREE.Vector2(0.30, 0.30);
      m.color = new THREE.Color(0x5c5c62);
      m.roughness = 0.85;
      m.clearcoat = 0.95;
      m.clearcoatRoughness = 0.10;
      m.envMapIntensity = 1.0;
      this._coverMat = m;
    }
    return this._coverMat;
  }

  _marbleMaterial() {
    if (!this._marbleMat) {
      this._marbleMat = new THREE.MeshStandardMaterial({
        color: 0x1a1a1c, roughness: 0.72, metalness: 0.0, envMapIntensity: 0.7,
      });
    }
    return this._marbleMat;
  }

  _blurMaterial() {
    if (!this._blurMat) {
      this._blurMat = new THREE.MeshBasicMaterial({
        map: blurTexture(), transparent: true, opacity: 0,
        depthWrite: false, side: THREE.DoubleSide, toneMapped: true,
      });
    }
    return this._blurMat;
  }

  // -- linkage --------------------------------------------------------------

  /**
   * Pickup points for one corner.
   *   `a` chassis-side, car-local. `b` upright-side, relative to the hub.
   * Fronts are pushrod-actuated, rears pullrod-actuated (as on a modern car),
   * which is why the rear rocker pickup sits low and the front one high.
   */
  _cornerLinks(c, hubX) {
    const zi = c.z;
    const inX = c.side * (c.front ? 0.215 : 0.245);
    const outX = c.side * (c.track / 2 - 0.075) - hubX;
    const fore = c.front ? -1 : 1;
    return [
      // upper wishbone
      { a: new THREE.Vector3(inX * 0.80, 0.352, zi - 0.335), b: new THREE.Vector3(outX, 0.128, -0.020), chord: 0.062, thick: 0.020 },
      { a: new THREE.Vector3(inX * 0.80, 0.340, zi + 0.355), b: new THREE.Vector3(outX, 0.128, 0.020), chord: 0.062, thick: 0.020 },
      // lower wishbone
      { a: new THREE.Vector3(inX, 0.118, zi - 0.360), b: new THREE.Vector3(outX, -0.140, -0.022), chord: 0.072, thick: 0.024 },
      { a: new THREE.Vector3(inX, 0.112, zi + 0.385), b: new THREE.Vector3(outX, -0.140, 0.022), chord: 0.072, thick: 0.024 },
      // track rod / toe link
      { a: new THREE.Vector3(inX * 0.86, 0.205, zi + fore * 0.245), b: new THREE.Vector3(outX - c.side * 0.010, -0.030, fore * 0.092), chord: 0.048, thick: 0.015, steers: true },
      // pushrod (front) / pullrod (rear)
      c.front
        ? { a: new THREE.Vector3(inX * 0.62, 0.430, zi + 0.235), b: new THREE.Vector3(outX - c.side * 0.010, -0.128, 0.005), chord: 0.052, thick: 0.017, dark: true }
        : { a: new THREE.Vector3(inX * 0.62, 0.130, zi - 0.290), b: new THREE.Vector3(outX - c.side * 0.010, 0.120, 0.005), chord: 0.052, thick: 0.017, dark: true },
    ];
  }

  /** Distant cars get one merged, static linkage mesh instead of 24 movers. */
  _buildStaticLinkage() {
    const geo = assets.geometry('wheels/linkage/static', () => {
      const parts = [];
      const scratch = new THREE.Mesh(new THREE.BufferGeometry());
      for (const w of this.wheels) {
        for (const l of w.links) {
          const g = buildAeroLinkGeometry(l.chord, l.thick);
          _a.copy(l.a);
          _b.copy(l.b).add(w.travelPivot.position);
          orientLink(scratch, _a, _b);
          scratch.updateMatrix();
          g.applyMatrix4(scratch.matrix);
          parts.push(g);
        }
      }
      return mergeGeometries(parts);
    });
    // Same material as the per-corner links above, or the LOD swap changes the
    // colour of the suspension as a car crosses 70 m.
    const m = new THREE.Mesh(geo, this.materials.carbonMatte);
    m.castShadow = true;
    this.group.add(m);
  }

  _updateLinks() {
    for (const w of this.wheels) {
      if (!w.linkMeshes) continue;
      const hub = w.travelPivot.position;
      for (let i = 0; i < w.links.length; i++) {
        const l = w.links[i];
        _a.copy(l.a);
        _b.copy(l.b);
        if (l.steers) _b.applyAxisAngle(_up, w.steerPivot.rotation.y);
        _b.add(hub);
        orientLink(w.linkMeshes[i], _a, _b);
      }
    }
  }

  // -- public API -----------------------------------------------------------

  setSteer(rad) {
    this.steerAngle = rad;
    for (const w of this.wheels) {
      if (!w.front) continue;
      // Ackermann: the inside wheel turns more.
      const ack = 1 + (w.side === Math.sign(rad) ? 0.14 : -0.10) * Math.min(1, Math.abs(rad) * 4);
      w.steerPivot.rotation.y = -rad * ack;
    }
    this._updateLinks();
  }

  /**
   * Absolute wheel angle per corner. The frame-to-frame delta also drives the
   * rotation blur, so no extra plumbing is needed to make wheels smear.
   */
  setSpin(angles) {
    let fastest = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const d = Math.abs(angles[i] - w.spin);
      w.prevSpin = w.spin;
      w.spin = angles[i];
      w.spinGroup.rotation.x = angles[i];
      const u = w.tyreMat.userData.uniforms;
      if (u) u.uSpin.value = angles[i];
      // The physics wraps nothing, so guard against reset jumps.
      if (d < 3) fastest = Math.max(fastest, d);
    }
    // ~1/60 s per call; 0.9 rad/frame ~= 54 rad/s ~= 70 km/h.
    this._autoBlur = clamp((fastest - 0.55) / 1.5, 0, 1);
    if (this._blurOverride === undefined) this._applyBlur(this._autoBlur);
  }

  /** Travel in metres, positive = suspension compressed (wheel moves up). */
  setSuspension(travel) {
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      w.travel = travel[i];
      // More load -> deeper contact patch and a fatter sidewall bulge.
      w.squash = clamp(TYRE_SQUASH_STATIC + travel[i] * 0.22, 0.0025, 0.020);
      w.travelPivot.position.y = TYRE_RADIUS - w.squash + travel[i];
      const u = w.tyreMat.userData.uniforms;
      if (u) {
        u.uSquash.value = w.squash;
        u.uBulge.value = 0.030 + (w.squash / 0.020) * 0.055;
      }
    }
    this._updateLinks();
  }

  setCompound(compound) {
    if (compound === this.compound || !COMPOUNDS.includes(compound)) return;
    const wasWet = WET_COMPOUNDS.has(this.compound);
    this.compound = compound;
    const maps = tyreMaps(compound);
    for (const m of this.tyreMaterials) {
      m.map = maps.map;
      m.normalMap = maps.normalMap;
      m.aoMap = m.roughnessMap = m.metalnessMap = maps.ormMap;
      m.needsUpdate = true;
    }
    this._bandMaterial().color.copy(bandColour(compound));

    // Wet compounds carry real tread blocks, so the carcass geometry changes.
    const isWet = WET_COMPOUNDS.has(compound);
    if (isWet !== wasWet) {
      const kind = isWet ? 'wet' : 'slick';
      for (const w of this.wheels) {
        const hw = w.halfWidth;
        const base = assets.geometry(`wheels/tyre/${hw}/${kind}`, () => buildTyreGeometry(hw, isWet));
        const geo = w.side > 0 ? base : assets.geometry(`wheels/tyre/${hw}/${kind}/m`, () => mirrorU(base));
        w.spinGroup.children.find((o) => o.material === w.tyreMat).geometry = geo;
      }
    }
  }

  /** 0..1 of peak disc temperature; scalar or per-corner. */
  setBrakeGlow(vals) {
    const arr = Array.isArray(vals) ? vals : [vals, vals, vals, vals];
    for (let i = 0; i < 4; i++) {
      // Fronts do ~65 % of the braking, so they run visibly hotter.
      const t = Math.max(clamp(arr[i], 0, 1), BRAKE_FLOOR);
      applyHeat(this.discMaterials[i], t * (i < 2 ? 1.0 : 0.82));
    }
  }

  /**
   * Tyre carcass temperature in deg C. Hot rubber goes greasy and picks up a
   * wet-looking sheen; cold rubber is flat and matte.
   */
  setTyreTemp(temps) {
    for (let i = 0; i < 4; i++) {
      const t = clamp((temps[i] - 70) / 65, 0, 1);
      const m = this.tyreMaterials[i];
      m.roughness = 1.0 - t * 0.34;
      m.sheen = 0.35 + t * 0.45;
      m.sheenRoughness = 0.62 - t * 0.30;
      m.envMapIntensity = 0.72 + t * 0.85;
    }
  }

  /** 0..1 marbles and rubber pickup on the tyre shoulders. */
  setRubberPickup(t) {
    this.pickup = clamp(t, 0, 1);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    for (const w of this.wheels) {
      if (!w.marbles) continue;
      const slots = w.marbles.userData.slots;
      for (let i = 0; i < slots.length; i++) {
        const sl = slots[i];
        const k = clamp(this.pickup * 1.4 - i / slots.length * 0.5, 0, 1);
        p.set(sl.x, sl.y, sl.z);
        s.setScalar(sl.s * k);
        m.compose(p, q, s);
        w.marbles.setMatrixAt(i, m);
      }
      w.marbles.instanceMatrix.needsUpdate = true;
      w.marbles.visible = this.pickup > 0.02;
    }
  }

  /** Manual override for the rotation blur; pass `null` to go back to auto. */
  setWheelBlur(t) {
    this._blurOverride = t === null || t === undefined ? undefined : clamp(t, 0, 1);
    this._applyBlur(this._blurOverride ?? this._autoBlur ?? 0);
  }

  _applyBlur(t) {
    if (this.blur === t) return;
    this.blur = t;
    if (!this._blurMat) return;
    this._blurMat.opacity = t * 0.80;
    const on = t > 0.02;
    for (const w of this.wheels) if (w.blurPlane) w.blurPlane.visible = on;
  }

  update() { /* the setters do all the work; nothing is time-integrated here */ }

  dispose() {
    this._restoreBrakeHeat?.();
    for (const m of this.tyreMaterials) m.dispose();
    for (const m of this.discMaterials) m.dispose();
    this._bandMat?.dispose();
    this._coverMat?.dispose();
    this._marbleMat?.dispose();
    this._blurMat?.dispose();
  }
}

export function buildWheelSet(materials, opts) {
  const set = new WheelSet(materials, opts);
  (opts.chassis ?? new THREE.Group()).add(set.group);
  return set;
}
