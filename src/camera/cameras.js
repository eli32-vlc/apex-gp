/**
 * APEX GP — camera rig.
 *
 * One PerspectiveCamera driven by swappable behaviours. All of them are
 * critically-damped springs rather than hard parenting, which is what gives a
 * broadcast/game camera its weight.
 *
 * MODES
 *   chase    classic behind-the-car, spring damped, FOV opens with speed
 *   cockpit  driver eye position inside the halo, tiny head lag
 *   halo     onboard "T-cam" above the roll hoop
 *   tv       trackside broadcast tower; auto-selects the nearest camera ahead
 *   hero     slow beauty orbit around a stationary car
 *   wide     high, wide establishing shot of a circuit section
 *
 * PUBLIC API
 *   new CameraRig(camera, { circuit })
 *   rig.setMode('chase'|'cockpit'|'halo'|'tv'|'hero'|'wide')
 *   rig.follow(target)          target = { position, quaternion, speed, telemetry }
 *   rig.update(dt)
 *   rig.snap()                  teleport the spring to its target (use after a cut)
 *   rig.addShake(amount)        0..1 impulse (kerb strike, lockup, contact)
 */

import * as THREE from 'three';
import { clamp, lerp, makeRng, hashSeed } from '../core/rng.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _ffPos = new THREE.Vector3();
const _ffLook = new THREE.Vector3();
const _zero = new THREE.Vector3();

export const CAMERA_MODES = ['chase', 'cockpit', 'halo', 'tv', 'hero', 'wide'];

export class CameraRig {
  constructor(camera, { circuit, topSpeed = 95 } = {}) {
    this.camera = camera;
    this.circuit = circuit;
    this.topSpeed = topSpeed;
    this.mode = 'chase';
    this.target = null;

    this.position = new THREE.Vector3();
    this.lookAt = new THREE.Vector3();
    this.velocity = new THREE.Vector3();
    this.lookVelocity = new THREE.Vector3();

    this.baseFov = 62;
    this.fov = 62;
    this.shake = 0;
    this.time = 0;
    this.rng = makeRng(hashSeed('camera'));
    this.orbitAngle = 0;
    this.orbitSpeed = 0.22;   // set to 0 for a deterministic hero pose
    this.roll = 0;

    this.tvCameras = circuit ? this._buildTvCameras(circuit) : [];
    this._activeTv = 0;
  }

  /** Trackside broadcast positions: outside the corner, elevated, every ~200 m. */
  _buildTvCameras(circuit) {
    const cams = [];
    const spacing = 190;
    for (let s = 0; s < circuit.length; s += spacing) {
      const sm = circuit.sampleAt(s);
      // Put the tower on the outside of whatever the track is doing here.
      const side = sm.curvature !== 0 ? -Math.sign(sm.curvature) : (cams.length % 2 ? 1 : -1);
      const dist = 17 + this.rng() * 9;
      const height = 7.5 + this.rng() * 5.5;
      const p = new THREE.Vector3().copy(sm.position)
        .addScaledVector(sm.right, side * (circuit.halfWidth + dist));
      p.y += height;
      cams.push({ s, position: p, side });
    }
    return cams;
  }

  setMode(mode) {
    if (!CAMERA_MODES.includes(mode)) return this;
    this.mode = mode;
    this.needsSnap = true;
    return this;
  }

  cycleMode() {
    const i = CAMERA_MODES.indexOf(this.mode);
    return this.setMode(CAMERA_MODES[(i + 1) % CAMERA_MODES.length]);
  }

  follow(target) { this.target = target; return this; }

  addShake(a) { this.shake = Math.min(1.4, this.shake + a); }

  snap() { this.needsSnap = true; }

  _carFrame(t) {
    _fwd.set(0, 0, -1).applyQuaternion(t.quaternion);
    _right.set(1, 0, 0).applyQuaternion(t.quaternion);
  }

  update(dt) {
    const t = this.target;
    if (!t) return;
    this.time += dt;
    this._carFrame(t);

    const speed = t.speed ?? 0;
    const speedN = clamp(speed / this.topSpeed, 0, 1);
    let desiredPos = _v, desiredLook = _v2;
    let stiffness = 9, lookStiffness = 12, fovTarget = this.baseFov, rollTarget = 0;

    switch (this.mode) {
      case 'cockpit': {
        // Driver's eye point: just behind the dash, under the halo.
        // Behind the halo hoop, at helmet height, so the halo and mirrors frame
        // the shot the way a real onboard does.
        desiredPos.copy(t.position)
          .addScaledVector(_fwd, 0.30)
          .addScaledVector(_up, 0.76);
        desiredLook.copy(t.position).addScaledVector(_fwd, 30).addScaledVector(_up, 0.86);
        // Rigidly attached: a spring on a cockpit camera lags laterally by
        // a/k metres in a corner, which throws the car off-centre.
        stiffness = 1e6; lookStiffness = 30;
        fovTarget = 58 + speedN * 10;
        rollTarget = -(t.telemetry?.gLat ?? 0) * 0.012;
        break;
      }
      case 'halo': {
        desiredPos.copy(t.position)
          .addScaledVector(_fwd, -0.55)
          .addScaledVector(_up, 1.05);
        desiredLook.copy(t.position).addScaledVector(_fwd, 30).addScaledVector(_up, 0.95);
        stiffness = 1e6; lookStiffness = 22;
        fovTarget = 66 + speedN * 8;
        break;
      }
      case 'tv': {
        const s = t.telemetry?.trackS ?? 0;
        // Choose the camera the car is approaching or has just passed.
        let best = 0, bestD = Infinity;
        for (let i = 0; i < this.tvCameras.length; i++) {
          const d = this.circuit.wrapS(this.tvCameras[i].s - s + 60);
          if (d < bestD) { bestD = d; best = i; }
        }
        if (best !== this._activeTv) { this._activeTv = best; this.needsSnap = true; }
        const cam = this.tvCameras[this._activeTv];
        desiredPos.copy(cam.position);
        desiredLook.copy(t.position).addScaledVector(_up, 0.5);
        stiffness = 1e6;         // the tower is fixed
        lookStiffness = 9;
        const dist = cam.position.distanceTo(t.position);
        fovTarget = clamp(46 - (60 - clamp(dist, 12, 120)) * 0.28, 14, 46);
        break;
      }
      case 'hero': {
        // Orbit in the CAR's frame, so a given angle always frames the same
        // three-quarter view whatever direction the car happens to be pointing.
        this.orbitAngle += dt * this.orbitSpeed;
        const r = 8.6;
        desiredPos.copy(t.position)
          .addScaledVector(_right, Math.cos(this.orbitAngle) * r)
          .addScaledVector(_fwd, Math.sin(this.orbitAngle) * r)
          .addScaledVector(_up, 1.35 + Math.cos(this.orbitAngle * 0.8) * 0.35);
        desiredLook.copy(t.position).addScaledVector(_up, 0.50);
        stiffness = 1e6; lookStiffness = 1e6;
        fovTarget = 40;
        break;
      }
      case 'wide': {
        desiredPos.copy(t.position)
          .addScaledVector(_fwd, -42)
          .addScaledVector(_right, 30)
          .addScaledVector(_up, 34);
        desiredLook.copy(t.position).addScaledVector(_fwd, 34);
        stiffness = 3; lookStiffness = 4;
        fovTarget = 44;
        break;
      }
      case 'chase':
      default: {
        const back = 7.4 + speedN * 1.8;
        const height = 2.05 + speedN * 0.30;
        desiredPos.copy(t.position)
          .addScaledVector(_fwd, -back)
          .addScaledVector(_up, height);
        desiredLook.copy(t.position)
          .addScaledVector(_fwd, 3.5 + speedN * 5.5)
          .addScaledVector(_up, 0.72);
        stiffness = 7.5 + speedN * 3.5;
        lookStiffness = 10;
        fovTarget = 58 + speedN * 16;
        rollTarget = -(t.telemetry?.gLat ?? 0) * 0.020;
        break;
      }
    }

    // Velocity of the ideal camera pose. Without feeding this into the spring
    // the camera lags by 2*v/omega — about 35 m at racing speed.
    if (this.needsSnap) this._prevPos = null;
    if (!this._prevPos) { this._prevPos = desiredPos.clone(); this._prevLook = desiredLook.clone(); }
    _ffPos.subVectors(desiredPos, this._prevPos).divideScalar(Math.max(dt, 1e-4));
    _ffLook.subVectors(desiredLook, this._prevLook).divideScalar(Math.max(dt, 1e-4));
    // A teleporting target (mode change, car reset) must not launch the spring.
    if (_ffPos.lengthSq() > 200 * 200) _ffPos.setLength(200);
    if (_ffLook.lengthSq() > 200 * 200) _ffLook.setLength(200);
    this._prevPos.copy(desiredPos);
    this._prevLook.copy(desiredLook);

    if (this.needsSnap) {
      this.position.copy(desiredPos);
      this.lookAt.copy(desiredLook);
      this.velocity.copy(_ffPos);
      this.lookVelocity.copy(_ffLook);
      this.fov = fovTarget;
      this.needsSnap = false;
    } else {
      springTo(this.position, this.velocity, desiredPos, stiffness, dt, _ffPos);
      springTo(this.lookAt, this.lookVelocity, desiredLook, lookStiffness, dt, _ffLook);
      this.fov = lerp(this.fov, fovTarget, 1 - Math.exp(-dt * 4));
    }

    // Shake: decays fast, scales with speed and off-track roughness.
    this.shake *= Math.exp(-dt * 6.5);
    const road = (t.telemetry && t.telemetry.onTrack === false) ? 0.5 : 0.0;
    const amp = (this.shake + road * speedN * 0.4 + speedN * speedN * 0.035) * 0.16;
    const sx = Math.sin(this.time * 61.3) * Math.sin(this.time * 23.1);
    const sy = Math.sin(this.time * 47.7 + 1.3) * Math.sin(this.time * 31.7);

    this.camera.position.copy(this.position);
    this.camera.position.x += sx * amp;
    this.camera.position.y += sy * amp;

    _m.lookAt(this.camera.position, this.lookAt, _up);
    _q.setFromRotationMatrix(_m);
    this.camera.quaternion.copy(_q);
    this.roll = lerp(this.roll, rollTarget, 1 - Math.exp(-dt * 5));
    this.camera.rotateZ(this.roll + sx * amp * 0.06);

    if (Math.abs(this.camera.fov - this.fov) > 0.01) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }
}

/**
 * Critically damped spring toward `to`, damping RELATIVE to the target's own
 * velocity `toVel` so a moving target is tracked without steady-state lag.
 */
function springTo(pos, vel, to, stiffness, dt, toVel = _zero) {
  if (stiffness > 1e5) { pos.copy(to); vel.copy(toVel); return; }
  const damping = 2 * Math.sqrt(stiffness);
  const ax = (to.x - pos.x) * stiffness - (vel.x - toVel.x) * damping;
  const ay = (to.y - pos.y) * stiffness - (vel.y - toVel.y) * damping;
  const az = (to.z - pos.z) * stiffness - (vel.z - toVel.z) * damping;
  vel.x += ax * dt; vel.y += ay * dt; vel.z += az * dt;
  pos.x += vel.x * dt; pos.y += vel.y * dt; pos.z += vel.z * dt;
}
