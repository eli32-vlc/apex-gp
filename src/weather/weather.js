/**
 * APEX GP — weather, wet track and the drying line.
 *
 * The whole system is driven by two scalars:
 *   `wetness`  0..1 how much standing water is on the track
 *   `rain`     0..1 how hard it is currently falling
 *
 * Those feed the sky (cloud coverage), the lighting (sun strength), the track
 * material (roughness + a puddle mask), the tyre grip multiplier used by the
 * vehicle model, and the rain/spray particle systems.
 *
 * The DRYING LINE is stored per circuit sample: rain wets everything evenly,
 * but cars dry the racing line first, so `dryness[i]` rises fastest where cars
 * actually run. The track shader reads it through a small data texture indexed
 * by arc length.
 *
 * PUBLIC API
 *   new Weather({ sky, lighting, circuit, scene, materials })
 *   weather.setState('dry'|'cloudy'|'damp'|'wet'|'storm', { immediate })
 *   weather.update(dt, cars)
 *   weather.wetness / weather.rain
 *   weather.gripAt(s, lateral)   -> 0..1 grip multiplier for the vehicle model
 *   weather.trackWetnessTexture  -> THREE.DataTexture (u = s / length)
 */

import * as THREE from 'three';
import { clamp, lerp, makeRng, hashSeed } from '../core/rng.js';

export const WEATHER_STATES = {
  dry: { wetness: 0.0, rain: 0.0, cloudCoverage: 0.30, cloudDensity: 0.85, sunScale: 1.0, label: 'DRY' },
  cloudy: { wetness: 0.0, rain: 0.0, cloudCoverage: 0.62, cloudDensity: 1.0, sunScale: 0.72, label: 'CLOUDY' },
  damp: { wetness: 0.30, rain: 0.05, cloudCoverage: 0.75, cloudDensity: 1.05, sunScale: 0.5, label: 'DAMP' },
  wet: { wetness: 0.75, rain: 0.55, cloudCoverage: 0.90, cloudDensity: 1.15, sunScale: 0.32, label: 'WET' },
  storm: { wetness: 1.0, rain: 1.0, cloudCoverage: 0.98, cloudDensity: 1.3, sunScale: 0.20, label: 'HEAVY RAIN' },
};

const RAIN_VERT = /* glsl */ `
attribute float aSeed;
uniform float uTime;
uniform vec3  uOrigin;
uniform float uExtent;
uniform float uFall;
uniform float uWind;
varying float vAlpha;
void main() {
  float sx = fract( sin( aSeed * 12.9898 ) * 43758.5453 );
  float sy = fract( sin( aSeed * 78.233 ) * 12345.6789 );
  float sz = fract( sin( aSeed * 39.425 ) * 24634.6345 );
  float h = 26.0;
  float y = mod( sy * h - uTime * uFall, h );
  vec3 p = uOrigin + vec3(
    ( sx - 0.5 ) * uExtent + ( h - y ) * uWind,
    y,
    ( sz - 0.5 ) * uExtent
  );
  vec4 mv = modelViewMatrix * vec4( p, 1.0 );
  gl_Position = projectionMatrix * mv;
  gl_PointSize = max( 1.0, 260.0 / max( -mv.z, 1.0 ) );
  vAlpha = smoothstep( 0.0, 3.0, y ) * ( 1.0 - smoothstep( 18.0, 26.0, y ) );
}
`;

const RAIN_FRAG = /* glsl */ `
uniform float uOpacity;
varying float vAlpha;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  // Elongated streak.
  float a = smoothstep( 0.5, 0.0, length( vec2( d.x * 4.5, d.y ) ) );
  gl_FragColor = vec4( vec3( 0.72, 0.80, 0.92 ), a * vAlpha * uOpacity );
}
`;

export class Weather {
  constructor({ sky, lighting, circuit, scene, carMaterials = [], trackMaterial = null } = {}) {
    this.sky = sky;
    this.lighting = lighting;
    this.circuit = circuit;
    this.scene = scene;
    this.carMaterials = carMaterials;
    this.trackMaterial = trackMaterial;

    this.state = 'dry';
    this.target = { ...WEATHER_STATES.dry };
    this.wetness = 0;
    this.rain = 0;
    this.time = 0;
    this.rng = makeRng(hashSeed('weather'));

    // Per-sample dryness: 1 = bone dry, 0 = fully wet.
    const n = circuit ? circuit.samples.length : 256;
    this.dryness = new Float32Array(n).fill(1);
    this.lineUsage = new Float32Array(n);
    this._texData = new Uint8Array(n * 4).fill(255);
    this.trackWetnessTexture = new THREE.DataTexture(this._texData, n, 1, THREE.RGBAFormat);
    this.trackWetnessTexture.wrapS = THREE.RepeatWrapping;
    this.trackWetnessTexture.needsUpdate = true;

    this._buildRain(scene);
  }

  _buildRain(scene) {
    if (!scene) return;
    const COUNT = 5000;
    const pos = new Float32Array(COUNT * 3);
    const seed = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) seed[i] = i + this.rng();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.rainMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uOrigin: { value: new THREE.Vector3() },
        uExtent: { value: 70 },
        uFall: { value: 22 },
        uWind: { value: 0.16 },
        uOpacity: { value: 0 },
      },
      vertexShader: RAIN_VERT,
      fragmentShader: RAIN_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    this.rainPoints = new THREE.Points(g, this.rainMaterial);
    this.rainPoints.frustumCulled = false;
    this.rainPoints.renderOrder = 30;
    this.rainPoints.visible = false;
    scene.add(this.rainPoints);
  }

  setState(name, { immediate = false } = {}) {
    const s = WEATHER_STATES[name] ?? WEATHER_STATES.dry;
    this.state = name;
    this.target = { ...s };
    if (immediate) {
      this.wetness = s.wetness;
      this.rain = s.rain;
      this.dryness.fill(1 - s.wetness);
      this._apply(true);
    }
    return this;
  }

  get label() { return this.target.label; }

  /** Grip multiplier at a track position; the drying line is the fast bit. */
  gripAt(s, lateral = 0) {
    if (!this.circuit) return 1 - this.wetness * 0.35;
    const i = this.circuit.sampleIndex(s);
    const racing = this.circuit.samples[i].racing;
    const onLine = clamp(1 - Math.abs(lateral - racing) / 3.2, 0, 1);
    const dry = clamp(this.dryness[i] * lerp(0.72, 1.0, onLine), 0, 1);
    const wet = 1 - dry;
    // Wet grip bottoms out around 0.62 of dry with the right tyre on.
    return 1 - wet * 0.38;
  }

  update(dt, cars, focus) {
    this.time += dt;
    const k = 1 - Math.exp(-dt * 0.35);
    this.wetness = lerp(this.wetness, this.target.wetness, k);
    this.rain = lerp(this.rain, this.target.rain, k * 1.6);

    // Wetting from rain, drying from sun and traffic.
    if (this.circuit) {
      const n = this.dryness.length;
      const wetRate = this.rain * 0.30 * dt;
      const sunRate = (1 - this.rain) * 0.020 * dt * (this.sky ? this.sky.sunIntensity() : 0.5);
      for (let i = 0; i < n; i++) {
        this.lineUsage[i] *= Math.exp(-dt * 0.5);
        const d = this.dryness[i] - wetRate + sunRate + this.lineUsage[i] * dt * 0.9;
        this.dryness[i] = clamp(d, 1 - this.target.wetness, 1);
      }
      if (cars) {
        for (const c of cars) {
          const i = this.circuit.sampleIndex(c.vehicle.trackS);
          const speedFactor = clamp(c.vehicle.speed / 60, 0, 1);
          for (let d = -3; d <= 3; d++) {
            const j = (i + d + n) % n;
            this.lineUsage[j] = Math.min(1.2, this.lineUsage[j] + speedFactor * 0.35);
          }
        }
      }
      // Publish to the GPU (R = dryness).
      for (let i = 0; i < n; i++) {
        const b = Math.round(this.dryness[i] * 255);
        this._texData[i * 4] = b; this._texData[i * 4 + 1] = b; this._texData[i * 4 + 2] = b;
      }
      this.trackWetnessTexture.needsUpdate = true;
    }

    if (this.rainMaterial) {
      this.rainMaterial.uniforms.uTime.value = this.time;
      this.rainMaterial.uniforms.uOpacity.value = this.rain * 0.55;
      if (focus) this.rainMaterial.uniforms.uOrigin.value.set(focus.x, focus.y - 2, focus.z);
      this.rainPoints.visible = this.rain > 0.02;
    }

    this._apply(false);
  }

  _apply() {
    if (this.sky) {
      this.sky.setClouds({
        coverage: lerp(this.sky.uniforms.uCloudCoverage.value, this.target.cloudCoverage, 0.02),
        density: lerp(this.sky.uniforms.uCloudDensity.value, this.target.cloudDensity, 0.02),
      });
    }
    if (this.lighting) {
      const scale = lerp(1, this.target.sunScale, clamp(this.wetness * 1.2 + this.rain, 0, 1));
      this.lighting.sun.intensity = (0.35 + 3.6 * (this.sky?.sunIntensity() ?? 0.8)) * scale;
      this.lighting.setEnvironmentIntensity(lerp(1.0, 0.65, 1 - scale));
    }
    if (this.trackMaterial) {
      this.trackMaterial.roughness = lerp(1.0, 0.22, this.wetness);
      this.trackMaterial.envMapIntensity = lerp(0.55, 2.2, this.wetness);
      this.trackMaterial.color.setScalar(lerp(1.0, 0.55, this.wetness));
      if (this.trackMaterial.normalScale) {
        this.trackMaterial.normalScale.setScalar(lerp(0.85, 0.30, this.wetness));
      }
    }
    for (const m of this.carMaterials) m.setWetness?.(this.wetness);
  }

  dispose() {
    this.rainPoints?.geometry.dispose();
    this.rainMaterial?.dispose();
    this.trackWetnessTexture.dispose();
  }
}
