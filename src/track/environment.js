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

const SPONSORS = [
  { name: 'APEX', bg: '#d81f2a', fg: '#ffffff', sub: 'MOTORSPORT' },
  { name: 'VELOCE', bg: '#0b2a5b', fg: '#ffd400', sub: 'ENERGY' },
  { name: 'KRONOS', bg: '#111417', fg: '#ff6a00', sub: 'CHRONOGRAPH' },
  { name: 'NITRO', bg: '#e8f000', fg: '#12140f', sub: 'FUELS' },
  { name: 'HALCYON', bg: '#00857a', fg: '#ffffff', sub: 'AVIATION' },
  { name: 'ZENITH', bg: '#f4f4f2', fg: '#0d1b3e', sub: 'BANK' },
  { name: 'OCTANE', bg: '#5b2d8e', fg: '#ffffff', sub: 'LUBRICANTS' },
  { name: 'AERON', bg: '#0f6fd6', fg: '#ffffff', sub: 'TYRES' },
  { name: 'PRIMA', bg: '#c8102e', fg: '#f5f5f5', sub: 'TELECOM' },
  { name: 'VORTEX', bg: '#1b1f24', fg: '#39ff88', sub: 'SYSTEMS' },
  { name: 'CIRRUS', bg: '#ff8a00', fg: '#1a1206', sub: 'CLOUD' },
  { name: 'MERIDIAN', bg: '#00304a', fg: '#8fd8ff', sub: 'PETROLEUM' },
];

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

function drawSponsor(ctx, s, x, y, w, h, rng) {
  ctx.fillStyle = s.bg;
  ctx.fillRect(x, y, w, h);
  const grad = ctx.createLinearGradient(x, y, x, y + h);
  grad.addColorStop(0, 'rgba(255,255,255,0.18)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.02)');
  grad.addColorStop(1, 'rgba(0,0,0,0.22)');
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, h);

  ctx.save();
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  ctx.globalAlpha = 0.20;
  ctx.fillStyle = s.fg;
  ctx.beginPath();
  ctx.moveTo(x + w * 0.68, y); ctx.lineTo(x + w * 0.88, y);
  ctx.lineTo(x + w * 0.72, y + h); ctx.lineTo(x + w * 0.52, y + h);
  ctx.closePath(); ctx.fill();
  ctx.globalAlpha = 1;

  ctx.fillStyle = s.fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `900 ${Math.round(h * 0.42)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
  const tx = x + w * 0.07;
  ctx.fillText(s.name, tx, y + h * 0.43);
  ctx.font = `700 ${Math.round(h * 0.14)}px Helvetica, Arial, sans-serif`;
  ctx.globalAlpha = 0.82;
  ctx.fillText(s.sub, tx + 3, y + h * 0.70);
  ctx.globalAlpha = 1;
  ctx.restore();

  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(x + w - 3, y, 3, h);
  if (rng && rng() < 0.3) {
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(x, y, w, h);
  }
}

/** Trackside hoarding strip — 12 sponsor panels across, ~30 m of world. */
function hoardingTexture(key = 'env/hoarding', seed = 7) {
  return canvasTexture(key, 3072, 256, (ctx, w, h) => {
    const rng = makeRng(hashSeed(key, seed));
    const n = 12;
    const pw = w / n;
    const order = SPONSORS.map((s, i) => ({ s, k: rng() + i * 0.01 }))
      .sort((a, b) => a.k - b.k).map((o) => o.s);
    for (let i = 0; i < n; i++) drawSponsor(ctx, order[i % order.length], i * pw, 0, pw, h, rng);
  });
}

/** Chain-link debris fencing: two woven diagonal wire families. */
function fenceTexture() {
  return assets.texture('env/fenceTex', () => {
    const S = 256;
    const px = new Uint8Array(S * S * 4);
    // Thick enough that the mip chain keeps a usable average alpha — a thin
    // chain link simply vanishes a hundred metres out.
    const wire = 4.4;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = (y * S + x) * 4;
        const d1 = Math.min(((x + y) % 32), 32 - ((x + y) % 32));
        const d2 = Math.min(((x - y + 512) % 32), 32 - ((x - y + 512) % 32));
        const m1 = clamp(wire - d1, 0, 1);
        const m2 = clamp(wire - d2, 0, 1);
        const over = ((x + y) % 64 < 32) ? m1 : m2;
        // Heavier horizontal tension cables every half tile.
        const cable = clamp(2.2 - Math.min(y % 128, 128 - (y % 128)), 0, 1);
        const a = Math.max(Math.max(m1, m2), cable);
        const shade = cable > 0.5 ? 0.86 : (over > 0.5 ? 1.0 : 0.68);
        px[i] = 176 * shade; px[i + 1] = 182 * shade; px[i + 2] = 190 * shade;
        px[i + 3] = Math.round(a * 255);
      }
    }
    const t = new THREE.DataTexture(px, S, S, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 8;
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

function tuftTexture() {
  return canvasTexture('env/tuft', 128, 128, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const r = makeRng(hashSeed('tuft'));
    for (let i = 0; i < 52; i++) {
      const x0 = w * (0.1 + r() * 0.8);
      const lean = (r() - 0.5) * w * 0.32;
      const height = h * (0.34 + r() * 0.64);
      const g = 108 + Math.floor(r() * 92);
      ctx.strokeStyle = `rgb(${Math.floor(g * 0.55)},${g},${Math.floor(g * 0.40)})`;
      ctx.lineWidth = 1.6 + r() * 2.8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x0, h);
      ctx.quadraticCurveTo(x0 + lean * 0.4, h - height * 0.6, x0 + lean, h - height);
      ctx.stroke();
    }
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

const TUFT_VERT = /* glsl */ `
attribute vec3 aTint;
attribute float aPhase;
uniform float uTime;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
#include <fog_pars_vertex>
void main() {
  vUv = uv;
  vec3 p = position;
  float bend = uv.y * uv.y;
  float w = sin( uTime * 1.7 + aPhase * 6.2831 ) * 0.5 + sin( uTime * 3.3 + aPhase * 11.0 ) * 0.2;
  p.x += w * 0.13 * bend;
  p.z += w * 0.08 * bend;
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
  vShade = 0.5 + 0.5 * uv.y;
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
  if ( t.a < 0.45 ) discard;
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
      corners.push({ gravel: r() < 0.55, blue: r() < 0.3, tyres: r() < 0.35 });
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
        // Wide swings of tone are what stop a big field reading as painted card.
        const shade = (0.52 + patch * 0.62) * (0.72 + patch2 * 0.62) * (0.86 + patch3 * 0.26);
        const r = shade * lerp(0.90, 1.26, wild);
        const g = shade * lerp(0.98, 0.90, wild);
        const bl = shade * lerp(0.56, 0.60, wild);
        col[ci++] = lerp(r, r * 0.50 + 0.36, far);
        col[ci++] = lerp(g, g * 0.50 + 0.38, far);
        col[ci++] = lerp(bl, bl * 0.50 + 0.50, far);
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
    const mat = assets.material('env/grass', () => breakTiling(new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps),
      vertexColors: true,
      roughness: 1, metalness: 0,
      envMapIntensity: 0.55,
      dithering: true,
    }), 0.19, 0.037, 0.55));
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
        shader.uniforms.uPaintA = { value: new THREE.Color(0x37a04c) };
        shader.uniforms.uPaintB = { value: new THREE.Color(0x2168d6) };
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
  float pv = vBlend.y * ( 1.0 - gv );
  vec3 paint = mix( uPaintA, uPaintB, vBlend.z );
  float luma = dot( diffuseColor.rgb, vec3( 0.333 ) );
  diffuseColor.rgb = mix( diffuseColor.rgb, paint * ( 0.75 + 2.6 * luma ), pv );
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
        const stripe = 0.93 + 0.14 * (Math.floor(sm.s / 26) % 2);
        const macro = fbm(((sm.position.x * 0.011) % 1 + 1) % 1, ((sm.position.z * 0.011) % 1 + 1) % 1, { freq: 6, octaves: 3, seed: 211 });
        for (let cix = 0; cix < COLS; cix++) {
          const t = side < 0 ? 1 - cix / (COLS - 1) : cix / (COLS - 1);
          const lat = side * lerp(inner, outer, t);
          _v.copy(sm.position).addScaledVector(sm.right, lat);
          _v.y = this._edgeY(sm, lat) - 0.015 - VERGE_DROP * t * t * t;
          pos.push(_v.x, _v.y, _v.z);
          uv.push(lat / 3, sm.s / 3);
          // Scorched dirt at the run-off edge -> healthy mown grass beyond.
          const dirt = 1 - smoothstep(0.0, 0.14, t);
          const shade = stripe * (0.72 + macro * 0.56) * lerp(1.05, 0.90, clamp(t * 1.4, 0, 1));
          col.push(
            shade * lerp(0.92, 1.85, dirt),
            shade * lerp(0.99, 1.52, dirt),
            shade * lerp(0.55, 1.05, dirt)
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
    const mat = assets.material('env/verge', () => breakTiling(new THREE.MeshStandardMaterial({
      ...mapsToMaterial(maps),
      vertexColors: true,
      roughness: 1, metalness: 0,
      envMapIntensity: 0.5,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      dithering: true,
    }), 0.235, 0.061, 0.5));
    mat.normalScale.set(1.5, 1.5);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'Verge';
    mesh.receiveShadow = true;
    return mesh;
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
      color: 0xffffff, roughness: 1, metalness: 1, envMapIntensity: 1.1,
    }));
    const hoardMat = assets.material('env/hoardingMat', () => new THREE.MeshStandardMaterial({
      map: hoardingTexture(), roughness: 0.45, metalness: 0.02, envMapIntensity: 0.9,
      side: THREE.DoubleSide,
    }));
    const fenceTex = fenceTexture();
    // Blended rather than alpha-tested: mipped chain link averages down to an
    // alpha far under any sane cutoff and the whole fence disappears at range.
    // Blending turns it into the grey haze a real debris fence photographs as.
    const fenceMat = assets.material('env/fenceMat', () => new THREE.MeshStandardMaterial({
      map: fenceTex, alphaMap: fenceTex, alphaTest: 0.02,
      transparent: true, depthWrite: false,
      side: THREE.DoubleSide, roughness: 0.5, metalness: 0.65,
      color: 0xc2cad2, envMapIntensity: 1.1,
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
          const row = { p: _v.clone(), t: sm.tangent, r: sm.right, s: arc, type: this.corr.type[ix], i: idx };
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
              const [o, h, u, vv] = cols[k];
              _v.copy(row.p).addScaledVector(outward, o);
              _v.y = row.p.y + h;
              target.pos.push(_v.x, _v.y, _v.z);
              target.uv.push(row.s * u, vv);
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
          // Sponsor hoarding standing on the barrier (~30 m per texture).
          emit(ad, rows, () => [[-0.02, 1.20, 1 / 30, 0], [0.06, 2.30, 1 / 30, 1]], false);
          // Catch fence: vertical panel then a raked head leaning over the track.
          emit(fen, rows, () => [
            [0.10, 2.30, 1 / 0.6, 2.30 / 0.6],
            [0.10, 4.55, 1 / 0.6, 4.55 / 0.6],
            [-0.58, 5.85, 1 / 0.6, 6.20 / 0.6],
          ], false);

          for (const row of rows) {
            const sArc = row.i * c.step;
            if (sArc % 3.9 < c.step) posts.push({ p: row.p, sm: c.samples[row.i], side });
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

  _fencePosts(list) {
    const geo = assets.geometry('env/fencepost', () => new Kit(0.6)
      .box(0.14, 4.5, 0.12, { y: 2.25 })
      .box(0.32, 0.10, 0.14, { y: 4.44 })
      .box(0.12, 1.5, 0.10, { y: 5.15, z: -0.32, rx: -0.42 })
      .box(0.36, 0.22, 0.36, { y: 0.11, colour: 0xdadad6 })
      .box(0.10, 2.5, 0.10, { y: 1.55, z: 0.66, rx: 0.42, colour: 0xf0f0f0 })
      .build());
    const mat = assets.material('env/fencepost', () => new THREE.MeshStandardMaterial({
      color: 0xa4acb3, vertexColors: true, roughness: 0.45, metalness: 0.88, envMapIntensity: 1.2,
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
    const bannerGeo = new THREE.PlaneGeometry(30, 1.6);
    const bannerMat = assets.material('env/standBanner', () => new THREE.MeshStandardMaterial({
      map: hoardingTexture('env/hoarding2', 19), roughness: 0.5, metalness: 0.02,
      side: THREE.DoubleSide, envMapIntensity: 0.9,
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
    const pwAdGeo = new THREE.PlaneGeometry(6.1, 0.95);
    const pwAdMat = assets.material('env/pitwallAd', () => new THREE.MeshStandardMaterial({
      map: hoardingTexture('env/hoarding3', 41), roughness: 0.45, metalness: 0.02,
      side: THREE.DoubleSide, envMapIntensity: 0.9,
    }));
    const pwAd = new THREE.InstancedMesh(pwAdGeo, pwAdMat, wallCount);
    wall.castShadow = wall.receiveShadow = true;
    for (let i = 0; i < wallCount; i++) {
      const sm = c.sampleAt(sStart + i * 6.1);
      const lat = -(hw + 1.6);
      _v.copy(sm.position).addScaledVector(sm.right, lat);
      _v.y = this._edgeY(sm, lat);
      this._alongTrack(sm, _q);
      _m.compose(_v, _q, _one);
      wall.setMatrixAt(i, _m);
      _v.addScaledVector(sm.right, 0.24).y += 0.55;
      _m.compose(_v, _q, _one);
      pwAd.setMatrixAt(i, _m);
    }
    wall.instanceMatrix.needsUpdate = true;
    pwAd.instanceMatrix.needsUpdate = true;
    group.add(wall, pwAd);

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
    const bannerMat = assets.material('env/gantryBanner', () => new THREE.MeshStandardMaterial({
      map: hoardingTexture('env/hoarding4', 88), roughness: 0.45, metalness: 0.02,
      side: THREE.DoubleSide, envMapIntensity: 0.95,
    }));
    const bannerGeo = new THREE.PlaneGeometry(span - 5, 2.1);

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
    for (let i = 0; i < n; i++) {
      const k = Math.abs(c.samples[i].curvature);
      const prev = Math.abs(c.samples[(i - 26 + n) % n].curvature);
      if (k > 0.0075 && prev < 0.0018) {
        const side = c.samples[i].curvature > 0 ? -1 : 1;
        distBoards.forEach((tex, bi) => add(tex, `d${bi}`, c.wrapS(i * c.step - (50 + bi * 50)), side, false));
      }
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
        .box(0.13, 2.5, 0.13, { x: -0.55, y: 1.25, colour: 0xb9bec3 })
        .box(0.13, 2.5, 0.13, { x: 0.55, y: 1.25, colour: 0xb9bec3 })
        .build());
      const postMat = assets.material('env/signpost', () => new THREE.MeshStandardMaterial({
        color: 0xffffff, vertexColors: true, roughness: 0.5, metalness: 0.6, envMapIntensity: 1.0,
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

    const count = Math.max(8, Math.floor(c.length / 280));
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

    const tvSpots = [0.08, 0.20, 0.30, 0.42, 0.56, 0.68, 0.80, 0.92];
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

  // -- vegetation -----------------------------------------------------------

  _buildGrassTufts() {
    const group = new THREE.Group();
    group.name = 'GrassTufts';
    if (this.detail === 'low') return group;
    const c = this.circuit;
    const n = c.samples.length;
    const rng = this.rng;
    const tex = tuftTexture();

    const card = (() => {
      const a = new THREE.PlaneGeometry(0.95, 0.72);
      a.translate(0, 0.36, 0);
      const b = a.clone(); b.rotateY(Math.PI / 2);
      const d = a.clone(); d.rotateY(Math.PI / 4);
      return mergeGeometries([a, b, d]);
    })();

    const TOTAL = this.detail === 'medium' ? 12000 : 34000;
    const CH = 12;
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
        // Two thirds sit on the verge, the rest carry on into the open field so
        // the ground detail does not stop at a hard line.
        const beyond = rng() < 0.32;
        const t = Math.pow(rng(), 0.55);
        const lat = side * (beyond
          ? vergeOuter + rng() * 55
          : lerp(inner + 0.4, vergeOuter, t));
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.addScaledVector(sm.tangent, (rng() - 0.5) * c.step);
        _v.y = (beyond ? this.terrainHeightAt(_v.x, _v.z) : this._vergeY(i, side, lat)) - 0.04;
        _q.setFromAxisAngle(UP, rng() * Math.PI);
        const sc = (beyond ? 0.9 : 0.62) + rng() * 1.0;
        _m.compose(_v, _q, _v2.set(sc, sc * (0.75 + rng() * 0.85), sc));
        mats.push(_m.clone());
        _col.setHSL(0.23 + rng() * 0.07, 0.34 + rng() * 0.26, 0.22 + rng() * 0.22);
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
          uLight: { value: new THREE.Color(1.5, 1.5, 1.45) },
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
        _col.setHSL(0.22 + rng() * 0.09, 0.32 + rng() * 0.26, 0.30 + rng() * 0.20);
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
      const a = new THREE.PlaneGeometry(2.8, 1.8); a.translate(0, 0.9, 0);
      const b = a.clone(); b.rotateY(Math.PI / 2);
      const d = a.clone(); d.rotateY(Math.PI / 4);
      return mergeGeometries([a, b, d]);
    });
    const bushMat = assets.material('env/bushMat', () => new THREE.MeshStandardMaterial({
      map: foliageSprite({ hue: 0.28 }), alphaTest: 0.45, side: THREE.DoubleSide,
      roughness: 0.95, metalness: 0, envMapIntensity: 0.7, color: 0x93ad78,
    }));
    // Hedgerow clumps rather than an even sprinkle — a uniform scatter is the
    // giveaway that vegetation was placed by a loop.
    const bushes = [];
    const n = c.samples.length;
    for (let clump = 0; clump < 190; clump++) {
      const i0 = Math.floor(rng() * n);
      const side = rng() < 0.5 ? -1 : 1;
      if (this.corr.skip[this._ci(i0, side)]) continue;
      const d0 = this.corr.carve[this._ci(i0, side)] + 1 + rng() * 26;
      const span = 6 + Math.floor(rng() * 16);
      for (let j = 0; j < span; j++) {
        const i = (i0 + Math.floor((rng() - 0.5) * 24) + n) % n;
        const sm = c.samples[i];
        const lat = side * (d0 + (rng() - 0.5) * 14);
        _v.copy(sm.position).addScaledVector(sm.right, lat);
        _v.addScaledVector(sm.tangent, (rng() - 0.5) * c.step * 4);
        _v.y = this.terrainHeightAt(_v.x, _v.z) - 0.15;
        _q.setFromAxisAngle(UP, rng() * Math.PI);
        const s = 0.55 + rng() * 1.15;
        _m.compose(_v, _q, _v2.set(s, s * (0.7 + rng() * 0.7), s));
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

  _buildDistantBuildings() {
    const group = new THREE.Group();
    group.name = 'Skyline';
    const geo = assets.geometry('env/building', () => new Kit(0.22)
      .box(1, 1, 1, { y: 0.5 })
      .box(0.58, 0.14, 0.58, { y: 1.07, colour: 0xbfc4c9 })
      .box(0.1, 0.24, 0.1, { x: 0.3, y: 1.26, colour: 0xa8adb3 })
      .build());
    const mat = assets.material('env/buildingMat', () => new THREE.MeshStandardMaterial({
      ...mapsToMaterial(assets.get('env/cityMaps', () => setRepeat(cloneMaps(concrete({ stain: 0.4, key: 'city' })), 3, 6))),
      vertexColors: true, color: 0x8f99a4, roughness: 0.92, metalness: 0.05, envMapIntensity: 1.0,
    }));

    const COUNT = 170;
    const inst = new THREE.InstancedMesh(geo, mat, COUNT);
    inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(COUNT * 3), 3);
    for (let i = 0; i < COUNT; i++) {
      const a = (i / COUNT) * Math.PI * 2 + this.rng() * 0.05;
      const r = this.radius + 420 + this.rng() * 2100;
      _v.set(this.centre.x + Math.cos(a) * r, 0, this.centre.z + Math.sin(a) * r);
      _v.y = this.terrainHeightAt(_v.x, _v.z) - 4;
      const tall = this.rng() < 0.3;
      _v2.set(
        tall ? 22 + this.rng() * 26 : 36 + this.rng() * 64,
        tall ? 48 + this.rng() * 110 : 12 + this.rng() * 18,
        tall ? 22 + this.rng() * 26 : 32 + this.rng() * 58
      );
      _q.setFromAxisAngle(UP, this.rng() * Math.PI);
      _m.compose(_v, _q, _v2);
      inst.setMatrixAt(i, _m);
      const g = 0.55 + this.rng() * 0.35;
      _col.setRGB(g * 0.96, g, g * 1.07);
      inst.setColorAt(i, _col);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    group.add(inst);
    setShadows(group, false, false);
    return group;
  }
}
