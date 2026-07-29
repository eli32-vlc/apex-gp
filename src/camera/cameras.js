/**
 * APEX GP — camera system.
 *
 * One PerspectiveCamera driven by swappable *solvers*. Every solver owns its
 * own spring state, so two of them can run at once and be cross-faded, which
 * is how mode changes and replay cuts stay smooth.
 *
 * MODES
 *   chase    behind-the-car; smoothed follow YAW (not a positional spring),
 *            corner look-ahead, speed-coupled FOV, roll into lateral g
 *   cockpit  driver eye point under the halo; helmet looks into the corner,
 *            head is thrown around by g, counter-rolls to stay level
 *   halo     the T-cam above the airbox
 *   bumper   nose cam, just behind the front axle, very low
 *   tv       a real world-feed: a ring of fixed trackside cameras that acquire
 *            the car, pan/tilt/zoom with operator lag + hand-held float, and
 *            hand off to each other with a hard cut
 *   hero     cinematic orbit with a dolly move (used by the `beauty` shot)
 *   wide     elevated establishing shot anchored to the circuit, not the car
 *
 * WHY THE CHASE CAM IS NOT A POSITION SPRING
 *   A critically damped spring with velocity feed-forward still lags a target
 *   by `a / k` metres.  An F1 car pulls ~3.5 g, so at k = 11 that is 3.2 m of
 *   steady-state error *sideways* through every corner — enough to push the car
 *   to the edge of frame.  Instead the follow BASIS (a yaw angle) is sprung and
 *   the camera is placed rigidly on that basis, so the lag shows up as the
 *   broadcast "camera swings wide on turn-in" and never as bad framing.
 *
 * PUBLIC API — see CONTRACT.md §5.
 */

import * as THREE from 'three';
import { clamp, lerp, makeRng, hashSeed } from '../core/rng.js';

/* -------------------------------------------------------------------------- */
/*  scratch — nothing in this file allocates per frame                         */
/* -------------------------------------------------------------------------- */
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _carUp = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _pos = new THREE.Vector3();
const _look = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _tmp2 = new THREE.Vector3();
const _dirA = new THREE.Vector3();
const _dirB = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _basis = new THREE.Vector3();
const _basisR = new THREE.Vector3();

export const CAMERA_MODES = ['chase', 'cockpit', 'halo', 'bumper', 'tv', 'hero', 'wide'];

/** Car-local mount points. Ground plane under the CoG is the origin, -Z fwd. */
export const MOUNTS = {
  // Eye point is a shade above a real driver's (0.80 m): from the true height
  // the halo pillar sits dead on the horizon and eats the apex. 0.93 m puts the
  // hoop across the lower third the way a broadcast onboard reads.
  cockpitEye: new THREE.Vector3(0.00, 0.930, 0.020),
  tcam: new THREE.Vector3(0.00, 1.165, 0.055),
  bumper: new THREE.Vector3(0.00, 0.330, -1.980),
  chaseFocus: new THREE.Vector3(0.00, 0.560, 0.150),
};

const TAU = Math.PI * 2;

/* -------------------------------------------------------------------------- */
/*  maths helpers                                                             */
/* -------------------------------------------------------------------------- */

function wrapAngle(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

function smootherstep(t) {
  t = clamp(t, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Deterministic value noise, C1 continuous — used for hand-held float. */
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}
function vnoise(x) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return (hash1(i) * (1 - u) + hash1(i + 1) * u) * 2 - 1;
}
/** Two octaves — enough character without looking like a sine wave. */
function fbm1(x) { return vnoise(x) * 0.72 + vnoise(x * 2.17 + 19.3) * 0.28; }

/**
 * Analytic damped-spring integrator. Solved in closed form rather than stepped
 * with explicit Euler, so it is unconditionally stable and — more usefully —
 * frame-rate independent: a 30 fps frame and two 60 fps frames land in exactly
 * the same place, which is what keeps captures reproducible.
 *
 * Returns [x, v] through the module-level `_sp` pair to avoid allocating.
 */
const _sp = [0, 0];
function solveSpring(x0, v0, k, dt, zeta) {
  const w = Math.sqrt(k);
  if (zeta >= 0.9999) {
    const e = Math.exp(-w * dt);
    const c = v0 + w * x0;
    _sp[0] = (x0 + c * dt) * e;
    _sp[1] = (v0 - dt * w * c) * e;
  } else {
    const a = zeta * w;
    const wd = w * Math.sqrt(1 - zeta * zeta);
    const e = Math.exp(-a * dt);
    const cs = Math.cos(wd * dt), sn = Math.sin(wd * dt);
    const B = (v0 + a * x0) / wd;
    _sp[0] = e * (x0 * cs + B * sn);
    _sp[1] = e * (v0 * cs - (a * B + wd * x0) * sn);
  }
  return _sp;
}

/** Scalar damped spring with velocity feed-forward. */
class Spring1 {
  constructor(x = 0) { this.x = x; this.v = 0; }
  set(x, v = 0) { this.x = x; this.v = v; return x; }
  step(to, k, dt, ffv = 0, zeta = 1) {
    // Solve in the target's own frame. `to` is the target at the END of the
    // step, so the error at the START is (x - to) + ffv*dt; forgetting that
    // term makes the feed-forward double-count and parks the spring a full
    // `ffv * dt / (1 - decay)` behind — metres, at racing speed.
    const r = solveSpring(this.x - to + ffv * dt, this.v - ffv, k, dt, zeta);
    this.x = r[0] + to;
    this.v = r[1] + ffv;
    return this.x;
  }
}

/** As above, on the shortest arc — the state is rebased before each step. */
class SpringAngle extends Spring1 {
  set(x, v = 0) { return super.set(wrapAngle(x), v); }
  step(to, k, dt, ffv = 0, zeta = 1) {
    this.x = to + wrapAngle(this.x - to);
    return super.step(to, k, dt, ffv, zeta);
  }
}

/** Vector spring with independent horizontal / vertical stiffness. */
class Spring3 {
  constructor() { this.x = new THREE.Vector3(); this.v = new THREE.Vector3(); }
  set(to, vel) { this.x.copy(to); if (vel) this.v.copy(vel); else this.v.set(0, 0, 0); }
  step(to, kh, kv, dt, ffv) {
    const fx = ffv ? ffv.x : 0, fy = ffv ? ffv.y : 0, fz = ffv ? ffv.z : 0;
    let r = solveSpring(this.x.x - to.x + fx * dt, this.v.x - fx, kh, dt, 1);
    this.x.x = r[0] + to.x; this.v.x = r[1] + fx;
    r = solveSpring(this.x.y - to.y + fy * dt, this.v.y - fy, kv, dt, 1);
    this.x.y = r[0] + to.y; this.v.y = r[1] + fy;
    r = solveSpring(this.x.z - to.z + fz * dt, this.v.z - fz, kh, dt, 1);
    this.x.z = r[0] + to.z; this.v.z = r[1] + fz;
    return this.x;
  }
}

/** direction(yaw) with the project's convention: forward = (-sin, 0, -cos). */
function yawDir(yaw, out) { return out.set(-Math.sin(yaw), 0, -Math.cos(yaw)); }
function yawRight(yaw, out) { return out.set(Math.cos(yaw), 0, -Math.sin(yaw)); }

/* -------------------------------------------------------------------------- */
/*  replay ring buffer                                                        */
/* -------------------------------------------------------------------------- */

const REPLAY_STRIDE = 13;   // px py pz qx qy qz qw speed gLat gLong trackS onTrack t

/**
 * Fixed-size ring of car states. Cheap enough (13 floats/sample) to run all the
 * time, so a replay is always available without the game having to arm it.
 */
export class ReplayBuffer {
  constructor({ seconds = 24, hz = 60 } = {}) {
    this.hz = hz;
    this.capacity = Math.max(8, Math.ceil(seconds * hz));
    this.data = new Float32Array(this.capacity * REPLAY_STRIDE);
    this.count = 0;
    this.head = 0;             // next write slot
    this.time = 0;             // wall time of the newest sample
    this._acc = 0;
    this._out = {
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      speed: 0,
      telemetry: { gLat: 0, gLong: 0, trackS: 0, onTrack: true },
    };
  }

  clear() { this.count = 0; this.head = 0; this.time = 0; this._acc = 0; }

  get seconds() { return this.capacity / this.hz; }
  get newest() { return this.time; }
  get oldest() { return this.count >= this.capacity ? this.time - (this.count - 1) / this.hz : 0; }
  get duration() { return Math.max(0, this.newest - this.oldest); }

  /** Feed one simulation frame. Resamples internally to the buffer rate. */
  push(dt, state) {
    if (!state || !state.position) return;
    this._acc += dt;
    const step = 1 / this.hz;
    if (this.count > 0 && this._acc < step) return;
    this._acc = this.count > 0 ? Math.min(this._acc - step, step) : 0;
    this.time += this.count > 0 ? step : 0;
    const d = this.data;
    const o = this.head * REPLAY_STRIDE;
    const p = state.position, q = state.quaternion, tm = state.telemetry;
    d[o] = p.x; d[o + 1] = p.y; d[o + 2] = p.z;
    d[o + 3] = q.x; d[o + 4] = q.y; d[o + 5] = q.z; d[o + 6] = q.w;
    d[o + 7] = state.speed ?? 0;
    d[o + 8] = tm ? (tm.gLat ?? 0) : 0;
    d[o + 9] = tm ? (tm.gLong ?? 0) : 0;
    d[o + 10] = tm ? (tm.trackS ?? 0) : 0;
    d[o + 11] = tm && tm.onTrack === false ? 0 : 1;
    d[o + 12] = this.time;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }

  /** Slot index of the i-th oldest sample. */
  _slot(i) {
    const start = this.count >= this.capacity ? this.head : 0;
    return (start + i) % this.capacity;
  }

  /** Interpolated state at wall time `t` (clamped into the buffer). */
  sample(t) {
    const out = this._out;
    if (this.count === 0) return out;
    const t0 = this.oldest;
    const f = clamp((t - t0) * this.hz, 0, this.count - 1);
    const i0 = Math.floor(f);
    const i1 = Math.min(this.count - 1, i0 + 1);
    const u = f - i0;
    const d = this.data;
    const a = this._slot(i0) * REPLAY_STRIDE;
    const b = this._slot(i1) * REPLAY_STRIDE;
    out.position.set(
      lerp(d[a], d[b], u),
      lerp(d[a + 1], d[b + 1], u),
      lerp(d[a + 2], d[b + 2], u),
    );
    _qa.set(d[a + 3], d[a + 4], d[a + 5], d[a + 6]);
    _qb.set(d[b + 3], d[b + 4], d[b + 5], d[b + 6]);
    out.quaternion.copy(_qa).slerp(_qb, u);
    out.speed = lerp(d[a + 7], d[b + 7], u);
    out.telemetry.gLat = lerp(d[a + 8], d[b + 8], u);
    out.telemetry.gLong = lerp(d[a + 9], d[b + 9], u);
    out.telemetry.trackS = d[u < 0.5 ? a + 10 : b + 10];
    out.telemetry.onTrack = d[a + 11] > 0.5;
    return out;
  }
}

/* -------------------------------------------------------------------------- */
/*  per-mode solver state                                                     */
/* -------------------------------------------------------------------------- */

class SolverState {
  constructor(fov) {
    this.pos = new THREE.Vector3();
    this.look = new THREE.Vector3();
    this.fov = fov;
    this.roll = 0;
    this.focus = 10;
    this.ready = false;
    this.yaw = new SpringAngle();
    this.pitch = new Spring1();
    this.aux = new SpringAngle();
    this.fovS = new Spring1(fov);
    this.body = new Spring3();
    this.lookS = new Spring3();
    this.head = new Spring3();
    this.prevYaw = 0;
    this.prevAim = 0;
    this.prevPitchAim = 0;
    this.prevLook = new THREE.Vector3();
    this.t = 0;
    this.i = 0;          // active trackside camera, tv only
    this.dwell = 0;
    this.seed = 0;
  }
}

/** Output frame of a solver. */
class Pose {
  constructor() {
    this.pos = new THREE.Vector3();
    this.look = new THREE.Vector3();
    this.up = new THREE.Vector3(0, 1, 0);
    this.fov = 60;
    this.roll = 0;
    this.focus = 10;
    this.shakeScale = 1;
  }
  copy(o) {
    this.pos.copy(o.pos); this.look.copy(o.look); this.up.copy(o.up);
    this.fov = o.fov; this.roll = o.roll; this.focus = o.focus;
    this.shakeScale = o.shakeScale;
    return this;
  }
}

/* -------------------------------------------------------------------------- */

export class CameraRig {
  constructor(camera, { circuit, topSpeed = 95, replaySeconds = 24 } = {}) {
    this.camera = camera;
    this.circuit = circuit;
    this.topSpeed = topSpeed;
    this.mode = 'chase';
    this.prevMode = 'chase';
    this.target = null;

    /** Final blended pose — `position`/`lookAt` are kept for compatibility. */
    this.position = new THREE.Vector3();
    this.lookAt = new THREE.Vector3();
    this.velocity = new THREE.Vector3();
    this.lookVelocity = new THREE.Vector3();

    this.baseFov = 62;
    this.fov = 62;
    this.roll = 0;
    this.focusDistance = 10;
    this.shake = 0;
    this.time = 0;
    this.rng = makeRng(hashSeed('camera'));
    this.needsSnap = true;

    // hero orbit (the `beauty` shot pokes these directly)
    this.orbitAngle = 0.72;
    this.orbitSpeed = 0.22;
    this.orbitAngleTrim = 0.42;  // pushes `orbitAngle` toward a true 3/4 front
    this.orbitRadius = 7.2;
    this.orbitHeight = 0.50;     // low: the car is shot from below its beltline
    this.orbitFov = 34;
    this.orbitDolly = 1;         // 0 disables the dolly-in/parallax move
    this.orbitLead = 0.06;       // 0..1 — how far the nose is off frame centre

    // transitions
    this.transitionTime = 0.85;
    this._blend = 1;
    this._blendRate = 0;

    // shake channels — impact (kerbs, contact) vs road (suspension velocity)
    this.roadShake = 0;
    this._suspPrev = null;
    this._suspRate = 0;

    this._states = new Map();
    this._poseA = new Pose();
    this._poseB = new Pose();
    this._pose = new Pose();

    this.tvCameras = circuit ? this._buildTvCameras(circuit) : [];
    this._activeTv = 0;
    this.tvHoldMin = 2.1;
    this.tvHoldMax = 9.0;

    // replay
    this.replay = new ReplayBuffer({ seconds: replaySeconds });
    this.recording = true;
    this.replaying = false;
    this._replayTime = 0;
    this._replayRate = 1;
  }

  /* ---------------------------------------------------------------- config */

  follow(target) { this.target = target; return this; }

  setMode(mode, opts) {
    if (!CAMERA_MODES.includes(mode)) return this;
    if (mode === this.mode) return this;
    // The world feed cuts. Blending a 65-degree chase into a 12-degree long
    // lens reads as a rocket launch, never as a camera change.
    const instant = opts === true || (opts && opts.instant)
      || mode === 'tv' || this.mode === 'tv';
    const dur = (opts && opts.transition) ?? this.transitionTime;
    this.prevMode = this.mode;
    this.mode = mode;
    if (instant || dur <= 0 || !this._states.has(this.prevMode)) {
      this._blend = 1; this._blendRate = 0; this.needsSnap = true;
    } else {
      this._blend = 0;
      this._blendRate = 1 / dur;
    }
    return this;
  }

  cycleMode() {
    const i = CAMERA_MODES.indexOf(this.mode);
    return this.setMode(CAMERA_MODES[(i + 1) % CAMERA_MODES.length]);
  }

  /** Hard cut: kills any in-flight transition and teleports every spring. */
  snap() {
    this.needsSnap = true;
    this._blend = 1;
    this._blendRate = 0;
    for (const s of this._states.values()) s.ready = false;
    return this;
  }

  /** 0..1 impulse — kerb strike, lockup, contact, gear shift. */
  addShake(a) { this.shake = Math.min(1.6, this.shake + a); return this; }

  setBaseFov(f) { this.baseFov = f; return this; }

  /* ---------------------------------------------------------------- replay */

  /**
   * Play the ring buffer back from `offset` seconds ago. The rig substitutes a
   * synthetic follow-target, so every camera mode works on replayed data.
   */
  startReplay({ offset = 10, rate = 0.6, mode = null } = {}) {
    if (this.replay.count < 4) return false;
    this._replayTime = Math.max(this.replay.oldest, this.replay.newest - offset);
    this._replayRate = rate;
    this.replaying = true;
    this.recording = false;
    if (mode) this.setMode(mode, { instant: true });
    else this.snap();
    return true;
  }

  stopReplay() {
    if (!this.replaying) return this;
    this.replaying = false;
    this.recording = true;
    this.replay.clear();
    this.snap();
    return this;
  }

  /* ------------------------------------------------------------ tv cameras */

  /**
   * A world-feed camera plan: towers on the outside of every meaningful corner,
   * low "apron" cameras tight to the barrier for the fast stuff, and a long
   * lens looking straight down each big straight.
   */
  _buildTvCameras(circuit) {
    const rng = makeRng(hashSeed('camera/tv-plan'));
    const cams = [];
    const step = circuit.step;
    const n = circuit.samples.length;

    // 1. Corner towers: find local maxima of |curvature|, spaced out.
    const used = [];
    const minGap = 95;
    const cand = [];
    for (let i = 0; i < n; i++) cand.push(i);
    cand.sort((a, b) => Math.abs(circuit.samples[b].curvature) - Math.abs(circuit.samples[a].curvature));
    for (const i of cand) {
      const s = i * step;
      if (Math.abs(circuit.samples[i].curvature) < 1 / 420) break;
      if (used.some((u) => {
        const d = Math.abs(circuit.wrapS(s - u) > circuit.length * 0.5
          ? circuit.wrapS(s - u) - circuit.length : circuit.wrapS(s - u));
        return d < minGap;
      })) continue;
      used.push(s);
      if (used.length >= 14) break;
    }

    for (const s of used) {
      const sm = circuit.sampleAt(s);
      const side = sm.curvature !== 0 ? -Math.sign(sm.curvature) : 1;
      const low = rng() < 0.34;
      const dist = low ? 8.5 + rng() * 4.5 : 15 + rng() * 13;
      const height = low ? 2.4 + rng() * 1.4 : 7.5 + rng() * 7.5;
      // Sit slightly before the apex so the car comes towards the lens.
      const back = 26 + rng() * 30;
      const at = circuit.sampleAt(circuit.wrapS(s - back));
      const p = new THREE.Vector3().copy(at.position)
        .addScaledVector(at.right, side * (circuit.halfWidth + dist));
      p.y += height;
      cams.push({
        s: circuit.wrapS(s - back), aimS: s, position: p, side,
        kind: low ? 'apron' : 'tower',
        lead: -170 - rng() * 60, trail: 70 + rng() * 60,
        seed: rng() * 1000, minFov: low ? 20 : 10.5, maxFov: low ? 62 : 40,
      });
    }

    // 2. Straight cameras: long lens on the centreline axis, far down the road.
    for (const z of (circuit.drsZones ?? [])) {
      const at = circuit.sampleAt(circuit.wrapS(z.endS - 12));
      const p = new THREE.Vector3().copy(at.position)
        .addScaledVector(at.right, (rng() < 0.5 ? 1 : -1) * (circuit.halfWidth + 11 + rng() * 8));
      p.y += 9 + rng() * 5;
      cams.push({
        s: circuit.wrapS(z.endS - 12), aimS: circuit.wrapS(z.endS - 12), position: p,
        side: 1, kind: 'straight',
        lead: -300 - rng() * 90, trail: 45,
        seed: rng() * 1000, minFov: 6.5, maxFov: 34,
      });
    }

    // 3. Backfill so no part of the lap is uncovered.
    const gap = 165;
    for (let s = 0; s < circuit.length; s += gap) {
      const near = cams.some((c) => {
        let d = circuit.wrapS(c.s - s);
        if (d > circuit.length * 0.5) d -= circuit.length;
        return Math.abs(d) < gap * 0.62;
      });
      if (near) continue;
      const sm = circuit.sampleAt(s);
      const side = sm.curvature !== 0 ? -Math.sign(sm.curvature) : (cams.length % 2 ? 1 : -1);
      const p = new THREE.Vector3().copy(sm.position)
        .addScaledVector(sm.right, side * (circuit.halfWidth + 13 + rng() * 12));
      p.y += 6.5 + rng() * 6;
      cams.push({
        s, aimS: circuit.wrapS(s + 55), position: p, side, kind: 'tower',
        lead: -180 - rng() * 50, trail: 80,
        seed: rng() * 1000, minFov: 10.5, maxFov: 42,
      });
    }

    cams.sort((a, b) => a.s - b.s);
    return cams;
  }

  /** Signed metres from camera `c` to the car (negative = car approaching). */
  _tvRel(c, s) {
    let d = this.circuit.wrapS(s - c.s);
    if (d > this.circuit.length * 0.5) d -= this.circuit.length;
    return d;
  }

  _tvScore(c, s, carPos) {
    const rel = this._tvRel(c, s);
    if (rel < c.lead || rel > c.trail) return -1;
    const d = c.position.distanceTo(carPos);
    if (d < 9 || d > 340) return -1;
    // Best when the car is still coming toward the lens and 40–140 m out.
    const approach = rel < 0 ? 1 : 0.35;
    const near = 1 - clamp(Math.abs(d - 78) / 150, 0, 1);
    // Depression angle: a world feed wants some sky in the top of frame. Almost
    // straight down (a crane over the apex) reads as a map, not a race.
    const elev = Math.asin(clamp((c.position.y - carPos.y) / d, -1, 1));
    const elevOk = 1 - clamp((elev - 0.22) / 0.50, 0, 1) * 0.80;
    const kindBias = c.kind === 'apron' ? 0.9 : c.kind === 'straight' ? 1.05 : 1;
    return (0.55 + near * 0.9) * approach * kindBias * elevOk;
  }

  /* ---------------------------------------------------------------- update */

  _state(mode) {
    let s = this._states.get(mode);
    if (!s) { s = new SolverState(this.baseFov); this._states.set(mode, s); }
    return s;
  }

  update(dt) {
    let t = this.target;
    if (!t) return;
    dt = Math.min(Math.max(dt, 1e-4), 0.1);
    this.time += dt;

    if (this.recording && !this.replaying) this.replay.push(dt, t);
    if (this.replaying) {
      this._replayTime += dt * this._replayRate;
      if (this._replayTime > this.replay.newest) this._replayTime = this.replay.oldest;
      t = this.replay.sample(this._replayTime);
    }
    this._live = t;

    this._carFrame(t);
    this._roadNoise(t, dt);

    const snap = this.needsSnap;
    const A = this._solve(this.mode, t, dt, snap, this._poseA);

    if (this._blend < 1) {
      this._blend = Math.min(1, this._blend + this._blendRate * dt);
      const B = this._solve(this.prevMode, t, dt, false, this._poseB);
      const u = smootherstep(this._blend);
      this._pose.copy(B);
      this._pose.pos.lerp(A.pos, u);
      this._pose.look.lerp(A.look, u);
      this._pose.fov = lerp(B.fov, A.fov, u);
      this._pose.roll = lerp(B.roll, A.roll, u);
      this._pose.focus = lerp(B.focus, A.focus, u);
      this._pose.shakeScale = lerp(B.shakeScale, A.shakeScale, u);
    } else {
      this._pose.copy(A);
    }

    this.needsSnap = false;
    this._apply(this._pose, t, dt);
  }

  _carFrame(t) {
    _fwd.set(0, 0, -1).applyQuaternion(t.quaternion);
    _right.set(1, 0, 0).applyQuaternion(t.quaternion);
    _carUp.set(0, 1, 0).applyQuaternion(t.quaternion);
    this._carYaw = Math.atan2(-_fwd.x, -_fwd.z);
    this._carPitch = Math.asin(clamp(-_fwd.y, -1, 1));
    // Roll about the car's own forward axis: +ve = rolled onto its right side.
    this._carRoll = Math.atan2(-_right.y, Math.max(1e-4, _carUp.y));
  }

  /**
   * Road excitation, measured from suspension VELOCITY rather than position, so
   * a car sitting compressed under load does not shake and a kerb strike does.
   * This is the channel that is deliberately decoupled from `addShake()`.
   */
  _roadNoise(t, dt) {
    const susp = t.telemetry && t.telemetry.suspension;
    if (susp && susp.length) {
      if (!this._suspPrev || this._suspPrev.length !== susp.length) {
        this._suspPrev = new Float32Array(susp.length);
        for (let i = 0; i < susp.length; i++) this._suspPrev[i] = susp[i];
      }
      let rate = 0;
      for (let i = 0; i < susp.length; i++) {
        rate += Math.abs(susp[i] - this._suspPrev[i]);
        this._suspPrev[i] = susp[i];
      }
      rate /= susp.length * Math.max(dt, 1e-4);
      // 0 at a smooth surface, 1 at a kerb.
      this._suspRate = lerp(this._suspRate, clamp(rate / 1.5, 0, 1), 1 - Math.exp(-dt * 14));
    } else {
      this._suspRate *= Math.exp(-dt * 4);
    }
    const speedN = clamp((t.speed ?? 0) / this.topSpeed, 0, 1);
    const off = (t.telemetry && t.telemetry.onTrack === false) ? 1 : 0;
    const excite = this._suspRate * 0.85 + off * 0.55 + speedN * speedN * 0.16;
    this.roadShake = lerp(this.roadShake, clamp(excite, 0, 1.2), 1 - Math.exp(-dt * 9));
    this.shake *= Math.exp(-dt * 5.2);
  }

  /* ---------------------------------------------------------------- solvers */

  _solve(mode, t, dt, snap, out) {
    const st = this._state(mode);
    st.t += dt;
    const first = snap || !st.ready;
    switch (mode) {
      case 'cockpit': this._solveOnboard(st, t, dt, first, out, 'cockpit'); break;
      case 'halo': this._solveOnboard(st, t, dt, first, out, 'halo'); break;
      case 'bumper': this._solveOnboard(st, t, dt, first, out, 'bumper'); break;
      case 'tv': this._solveTv(st, t, dt, first, out); break;
      case 'hero': this._solveHero(st, t, dt, first, out); break;
      case 'wide': this._solveWide(st, t, dt, first, out); break;
      default: this._solveChase(st, t, dt, first, out); break;
    }
    st.ready = true;
    return out;
  }

  /** Curvature `d` metres down the road, +ve = the track turns right. */
  _curvatureAhead(t, d) {
    const c = this.circuit;
    if (!c || !t.telemetry) return 0;
    const s = t.telemetry.trackS;
    if (s === undefined || s === null) return 0;
    return c.curvatureAt(c.wrapS(s + d));
  }

  /* ------------------------------------------------------------------ chase */

  _solveChase(st, t, dt, first, out) {
    const speed = t.speed ?? 0;
    const speedN = clamp(speed / this.topSpeed, 0, 1);
    const carYaw = this._carYaw;

    // --- follow basis -------------------------------------------------------
    // Spring the yaw, not the position. Feed-forward the car's own yaw rate so
    // a constant-radius corner produces zero lag and only turn-IN swings wide.
    const yawRate = first ? 0 : wrapAngle(carYaw - st.prevYaw) / dt;
    st.prevYaw = carYaw;
    const k = 34 - speedN * 10;              // looser at speed = more sweep
    if (first) st.yaw.set(carYaw, yawRate);
    else st.yaw.step(carYaw, k, dt, yawRate * 0.85, 0.92);
    // Never let the swing exceed 11 deg, or the car walks out of frame.
    st.yaw.x = carYaw + clamp(wrapAngle(st.yaw.x - carYaw), -0.195, 0.195);

    // Corner look-ahead: aim the whole rig slightly into the coming corner.
    const aheadD = 26 + speedN * 46;
    const kA = this._curvatureAhead(t, aheadD * 0.62);
    const lead = clamp(-kA * aheadD * 0.55, -0.30, 0.30);
    if (first) st.aux.set(lead); else st.aux.step(lead, 9, dt, 0, 1);

    const basisYaw = st.yaw.x + st.aux.x * 0.55;
    yawDir(st.yaw.x, _basis);
    yawRight(st.yaw.x, _basisR);

    // --- placement ----------------------------------------------------------
    const back = 6.6 + speedN * 2.0;
    const height = 2.02 + speedN * 0.30;
    // Follow the road's height, not the car's, so kerbs and crests do not
    // launch the camera; blend towards the car under big elevation change.
    _tmp.copy(t.position).addScaledVector(_basis, -back);
    let baseY = t.position.y;
    if (this.circuit && this.circuit.surfaceHeightAt) {
      const gy = this.circuit.surfaceHeightAt(_tmp.x, _tmp.z);
      // Over a crest the ground behind is far below the car; never let that
      // drop the lens under the car, or you end up filming the gearbox.
      if (Number.isFinite(gy)) {
        baseY = clamp(lerp(t.position.y, gy, 0.55), t.position.y - 0.85, t.position.y + 1.4);
        baseY = Math.max(baseY, gy + 0.25);
      }
    }
    _pos.set(_tmp.x, baseY + height, _tmp.z);
    // A little outside-of-corner offset: you see into the apex, like a real
    // helicopter-follow shot.
    _pos.addScaledVector(_basisR, clamp(kA * 260, -1.25, 1.25));
    // Pitch with the road so a crest does not point the lens at the sky.
    _pos.y += clamp(-this._carPitch, -0.35, 0.35) * back * 0.30;

    // Residual spring: soft vertically (heave over kerbs), stiff horizontally.
    if (first) st.body.set(_pos);
    else {
      _tmp2.copy(_pos).sub(st.prevLook);   // reuse prevLook as prev desired pos
      _tmp2.divideScalar(dt);
      st.body.step(_pos, 260, 46, dt, _tmp2);
    }
    st.prevLook.copy(_pos);
    out.pos.copy(st.body.x);

    // --- aim ----------------------------------------------------------------
    // Look at the car, then blend a fraction of the way toward a point down the
    // road. Blending DIRECTIONS (not points) bounds how far off-centre the car
    // can ever get, which is what keeps the framing honest in a hairpin.
    _tmp.copy(t.position)
      .addScaledVector(_fwd, MOUNTS.chaseFocus.z)
      .addScaledVector(_right, MOUNTS.chaseFocus.x);
    _tmp.y += MOUNTS.chaseFocus.y + 0.30;
    _dirA.copy(_tmp).sub(out.pos);
    const carDist = _dirA.length() || 1;
    _dirA.divideScalar(carDist);

    yawDir(basisYaw, _tmp2);
    _tmp2.y = clamp(-this._carPitch, -0.3, 0.3) * 0.55;
    _tmp2.normalize();
    const w = 0.34 + speedN * 0.16;
    _dirB.copy(_dirA).multiplyScalar(1 - w).addScaledVector(_tmp2, w).normalize();

    _look.copy(out.pos).addScaledVector(_dirB, carDist + 14 + speedN * 22);
    if (first) st.lookS.set(_look);
    else st.lookS.step(_look, 150, 150, dt, null);
    out.look.copy(st.lookS.x);

    out.fov = this._fovStep(st, 50 + speedN * 15, first, 7, dt);
    out.roll = -clamp(t.telemetry?.gLat ?? 0, -5, 5) * 0.0155 - this._carRoll * 0.25;
    out.focus = carDist;
    out.up.set(0, 1, 0);
    out.shakeScale = 0.85;
  }

  /* --------------------------------------------------------------- onboards */

  _solveOnboard(st, t, dt, first, out, kind) {
    const speed = t.speed ?? 0;
    const speedN = clamp(speed / this.topSpeed, 0, 1);
    const gLat = clamp(t.telemetry?.gLat ?? 0, -6, 6);
    const gLong = clamp(t.telemetry?.gLong ?? 0, -6, 6);

    const mount = kind === 'cockpit' ? MOUNTS.cockpitEye
      : kind === 'halo' ? MOUNTS.tcam : MOUNTS.bumper;

    _pos.copy(t.position)
      .addScaledVector(_right, mount.x)
      .addScaledVector(_carUp, mount.y)
      .addScaledVector(_fwd, -mount.z);

    let yawOff = 0, pitchOff = 0, roll = 0, fov;

    if (kind === 'cockpit') {
      // --- g-force head movement -------------------------------------------
      // The helmet is a mass on a neck: it lags the chassis, so it is thrown
      // OUTWARD in a corner and forward under braking.
      _tmp.set(0, 0, 0)
        .addScaledVector(_right, clamp(-gLat * 0.0135, -0.055, 0.055))
        .addScaledVector(_fwd, clamp(gLong * 0.0125, -0.05, 0.05));
      _tmp.y += -Math.abs(gLat) * 0.004;
      if (first) st.head.set(_tmp); else st.head.step(_tmp, 90, 90, dt, null);
      _pos.add(st.head.x);

      // --- helmet looks into the corner -------------------------------------
      const kA = this._curvatureAhead(t, 34 + speedN * 34);
      const steer = t.telemetry?.steer ?? 0;
      const want = clamp(-kA * 62 - steer * 0.10, -0.46, 0.46);
      yawOff = first ? st.aux.set(want) : st.aux.step(want, 26, dt, 0, 1);
      pitchOff = -0.052;
      // Drivers keep their eyes level: counter-roll most of the chassis roll,
      // then add a touch of lateral-g head tilt.
      roll = -this._carRoll * 0.40 - gLat * 0.0085;
      fov = 54 + speedN * 9;
      out.shakeScale = 1.35;
    } else if (kind === 'halo') {
      yawOff = 0;
      pitchOff = -0.030;
      roll = -this._carRoll * 0.10;
      fov = 51 + speedN * 9;
      out.shakeScale = 0.95;
    } else {
      yawOff = 0;
      pitchOff = 0.012;
      roll = 0;
      fov = 66 + speedN * 8;
      out.shakeScale = 1.6;
    }

    // Aim in the car's own frame so the horizon banks with the chassis.
    _dirA.copy(_fwd)
      .addScaledVector(_right, Math.tan(yawOff))
      .addScaledVector(_carUp, Math.tan(pitchOff))
      .normalize();

    out.pos.copy(_pos);
    out.look.copy(_pos).addScaledVector(_dirA, 60);
    out.fov = this._fovStep(st, fov, first, 6, dt);
    out.roll = roll;
    out.focus = kind === 'bumper' ? 12 : 22;
    // Onboards are bolted to the tub: the horizon banks with the chassis. The
    // driver's neck then takes a fraction of it back out (see `roll` above).
    out.up.copy(_carUp);
  }

  /* --------------------------------------------------------------------- tv */

  _solveTv(st, t, dt, first, out) {
    const c = this.circuit;
    const cams = this.tvCameras;
    if (!cams.length || !c) { this._solveChase(st, t, dt, first, out); return; }

    const s = t.telemetry?.trackS ?? 0;
    _tmp.copy(t.position); _tmp.y += 0.55;

    // --- handoff ------------------------------------------------------------
    // A world feed cuts, it never flies. The incumbent gets a scoring bonus and
    // a minimum dwell; it is dropped the moment the car leaves its arc.
    st.dwell += dt;
    if (st.i >= cams.length) st.i = 0;
    const curScore = this._tvScore(cams[st.i], s, _tmp);
    let best = st.i;
    let bestScore = curScore >= 0 && st.dwell < this.tvHoldMax ? curScore + 0.30 : -Infinity;
    if (first || curScore < 0 || st.dwell >= this.tvHoldMin) {
      for (let i = 0; i < cams.length; i++) {
        if (i === st.i) continue;
        const sc = this._tvScore(cams[i], s, _tmp);
        if (sc > bestScore) { bestScore = sc; best = i; }
      }
    }
    // Nothing has the car in shot (pit lane, off-track excursion): fall back to
    // whichever tower it is physically closest to.
    if (bestScore === -Infinity && curScore < 0) {
      let bd = Infinity;
      for (let i = 0; i < cams.length; i++) {
        const d = cams[i].position.distanceToSquared(_tmp);
        if (d < bd) { bd = d; best = i; }
      }
    }
    if (best !== st.i) { st.i = best; st.dwell = 0; first = true; }
    this._activeTv = st.i;
    const cam = cams[st.i];

    // --- pan / tilt with operator lag --------------------------------------
    _dirA.copy(_tmp).sub(cam.position);
    const dist = Math.max(2, _dirA.length());
    // Operators lead a fast car slightly on a long lens, barely at all up close.
    const leadT = clamp((dist - 45) / 1400, 0, 0.085);
    _tmp2.copy(_tmp).addScaledVector(_fwd, (t.speed ?? 0) * leadT);
    _dirA.copy(_tmp2).sub(cam.position);
    const aimYaw = Math.atan2(-_dirA.x, -_dirA.z);
    const aimPitch = Math.asin(clamp(_dirA.y / _dirA.length(), -1, 1));

    const yawRate = first ? 0 : wrapAngle(aimYaw - st.prevAim) / dt;
    const pitchRate = first ? 0 : (aimPitch - st.prevPitchAim) / dt;
    st.prevAim = aimYaw; st.prevPitchAim = aimPitch;

    // Slightly under-damped: the pan settles with one small overshoot, which is
    // the single most recognisable thing about a hand-operated long lens.
    const panK = 165;
    if (first) { st.yaw.set(aimYaw, yawRate); st.pitch.set(aimPitch, pitchRate); }
    else {
      st.yaw.step(aimYaw, panK, dt, yawRate * 0.93, 0.82);
      st.pitch.step(aimPitch, panK * 0.8, dt, pitchRate * 0.93, 0.86);
    }

    // --- hand-held float ----------------------------------------------------
    const sd = cam.seed;
    const jitter = clamp(0.0012 + dist * 0.000010, 0, 0.004);
    const ny = fbm1(st.t * 0.85 + sd) * jitter + fbm1(st.t * 3.9 + sd * 1.7) * jitter * 0.30;
    const np = fbm1(st.t * 0.72 + sd + 40) * jitter * 0.8 + fbm1(st.t * 4.3 + sd) * jitter * 0.25;

    const yaw = st.yaw.x + ny;
    const pitch = clamp(st.pitch.x + np, -1.35, 1.0);

    yawDir(yaw, _dirB).multiplyScalar(Math.cos(pitch));
    _dirB.y = Math.sin(pitch);

    out.pos.copy(cam.position);
    out.look.copy(cam.position).addScaledVector(_dirB, dist);

    // --- zoom ---------------------------------------------------------------
    // Constant subject size: hold ~13 m of horizontal frame on the car, but let
    // it breathe so the operator is not a robot.
    const spanH = 10.6 + clamp((dist - 55) * 0.115, -3.5, 26);
    const spanV = spanH / 1.778;
    let want = THREE.MathUtils.radToDeg(2 * Math.atan(spanV * 0.5 / dist));
    want = clamp(want, cam.minFov, cam.maxFov);
    want *= 1 + fbm1(st.t * 0.42 + sd * 0.5) * 0.012;
    out.fov = first ? st.fovS.set(want) : st.fovS.step(want, 26, dt, 0, 1);

    out.roll = fbm1(st.t * 0.55 + sd + 90) * 0.0045;
    out.focus = dist;
    out.up.set(0, 1, 0);
    out.shakeScale = 0.0;    // a tripod does not get the car's road shake
  }

  /* ------------------------------------------------------------------- hero */

  _solveHero(st, t, dt, first, out) {
    this.orbitAngle += dt * this.orbitSpeed;
    const a = this.orbitAngle + this.orbitAngleTrim;

    // A slow dolly: the radius and height breathe out of phase with the orbit
    // so the parallax reads even on a near-static shot.
    const breathe = this.orbitDolly * Math.sin(a * 0.63 + 0.4);
    const r = this.orbitRadius + breathe * 0.9;
    const h = this.orbitHeight + Math.sin(a * 0.81 + 1.1) * 0.16 * this.orbitDolly;

    // Orbit in the CAR's frame: a given angle always frames the same 3/4 view.
    // a = 0 -> the car's right flank, a = PI/2 -> dead ahead of the nose.
    _pos.copy(t.position)
      .addScaledVector(_right, Math.cos(a) * r)
      .addScaledVector(_fwd, Math.sin(a) * r);
    let gy = t.position.y;
    if (this.circuit && this.circuit.surfaceHeightAt) {
      const y = this.circuit.surfaceHeightAt(_pos.x, _pos.z);
      if (Number.isFinite(y)) gy = y;
    }
    _pos.y = gy + h;

    // Aim ahead of the CoG so the car sits back from centre with running room
    // in front of the nose, and low enough that the lens looks slightly UP at
    // the sidepod — the car then breaks the horizon instead of floating on it.
    const lead = this.orbitLead * r;
    _look.copy(t.position)
      .addScaledVector(_fwd, 0.35 + lead * 0.55)
      .addScaledVector(_right, -Math.sin(a) * lead * 0.9);
    _look.y = t.position.y + 1.05;

    out.pos.copy(_pos);
    out.look.copy(_look);
    out.fov = first ? st.fovS.set(this.orbitFov) : st.fovS.step(this.orbitFov, 12, dt, 0, 1);
    out.roll = 0;
    out.focus = _pos.distanceTo(t.position);
    out.up.set(0, 1, 0);
    out.shakeScale = 0;
  }

  /* ------------------------------------------------------------------- wide */

  _solveWide(st, t, dt, first, out) {
    const c = this.circuit;
    const speedN = clamp((t.speed ?? 0) / this.topSpeed, 0, 1);
    if (!c || !t.telemetry) {
      _pos.copy(t.position).addScaledVector(_fwd, -60).addScaledVector(_right, 40);
      _pos.y += 38;
      out.pos.copy(_pos);
      out.look.copy(t.position);
      out.fov = 34; out.roll = 0; out.focus = 90; out.up.set(0, 1, 0);
      out.shakeScale = 0;
      return;
    }
    // Anchor to the circuit, not the car: a helicopter holding station over the
    // outside of the corner while the car sweeps through the frame.
    const s = t.telemetry.trackS ?? 0;
    const sm = c.sampleAt(c.wrapS(s + 90));
    const side = sm.curvature !== 0 ? -Math.sign(sm.curvature) : 1;
    _pos.copy(sm.position)
      .addScaledVector(sm.right, side * (c.halfWidth + 58));
    _pos.y += 34;
    if (first) st.body.set(_pos);
    else st.body.step(_pos, 1.6, 1.6, dt, null);
    out.pos.copy(st.body.x);

    _look.copy(t.position).addScaledVector(_fwd, 26 + speedN * 26);
    _look.y += 2;
    if (first) st.lookS.set(_look); else st.lookS.step(_look, 26, 26, dt, null);
    out.look.copy(st.lookS.x);

    const dist = out.pos.distanceTo(t.position);
    const want = clamp(THREE.MathUtils.radToDeg(2 * Math.atan(26 / dist)), 16, 42);
    out.fov = first ? st.fovS.set(want) : st.fovS.step(want, 8, dt, 0, 1);
    out.roll = 0;
    out.focus = dist;
    out.up.set(0, 1, 0);
    out.shakeScale = 0;
  }

  _fovStep(st, want, first, k, dt) {
    return first ? st.fovS.set(want) : st.fovS.step(want, k, dt, 0, 1);
  }

  /* ---------------------------------------------------------------- compose */

  _apply(p, t, dt) {
    this.fov = p.fov;

    this.velocity.subVectors(p.pos, this.position).divideScalar(Math.max(dt, 1e-4));
    this.lookVelocity.subVectors(p.look, this.lookAt).divideScalar(Math.max(dt, 1e-4));
    this.position.copy(p.pos);
    this.lookAt.copy(p.look);
    this.focusDistance = p.focus;

    // ---- shake -------------------------------------------------------------
    // Two independent channels: `shake` is discrete impact energy, `roadShake`
    // is continuous surface excitation. They use different frequency sets so
    // they never beat against each other.
    const sc = p.shakeScale;
    const impact = this.shake * sc;
    const road = this.roadShake * sc;
    const T = this.time;
    const ix = fbm1(T * 21.0) * impact;
    const iy = fbm1(T * 18.3 + 7.7) * impact;
    const iz = fbm1(T * 15.1 + 3.1) * impact;
    const rx = (fbm1(T * 9.3 + 41.0) * 0.7 + fbm1(T * 27.7) * 0.3) * road;
    const ry = (fbm1(T * 11.7 + 63.0) * 0.7 + fbm1(T * 31.3) * 0.3) * road;

    const posAmp = 0.028;
    const rotAmp = 0.0075;

    _m.lookAt(this.position, this.lookAt, p.up);
    _q.setFromRotationMatrix(_m);

    this.camera.position.copy(this.position);
    this.camera.quaternion.copy(_q);
    // Positional shake in the camera's own frame keeps it readable at any FOV.
    this.camera.translateX((ix * 0.9 + rx * 0.5) * posAmp);
    this.camera.translateY((iy * 0.9 + ry * 0.5) * posAmp);
    this.camera.translateZ(iz * posAmp * 0.5);

    this.roll = lerp(this.roll, p.roll, 1 - Math.exp(-dt * 9));
    this.camera.rotateX((iy * 1.1 + ry) * rotAmp);
    this.camera.rotateY((ix * 1.1 + rx) * rotAmp);
    this.camera.rotateZ(this.roll + (iz * 0.6 + rx * 0.4) * rotAmp * 1.4);

    if (Math.abs(this.camera.fov - this.fov) > 0.005) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }
}
