/**
 * APEX GP — key light, cascaded shadows, IBL and exposure.
 *
 * CASCADED SHADOW MAPS
 *   Four stabilised cascades. The GLSL comes from three's own `CSMShader`, but
 *   it is installed by REPLACING the `lights_pars_begin` / `lights_fragment_begin`
 *   chunks globally instead of per material. That matters here: fifteen people
 *   are writing materials in this tree and `CSM.setupMaterial()` would stamp on
 *   their `onBeforeCompile` hooks. Patching the chunk means every lit material —
 *   including ones created later, cloned, or owned by someone else — gets CSM
 *   for free and nobody has to know.
 *
 *   Each cascade fits the bounding SPHERE of its frustum slice (constant radius
 *   under camera rotation) and its centre is snapped to the shadow-map texel
 *   grid in light space, so the shadow edges do not crawl while driving. Bias is
 *   normal-offset scaled by that cascade's world texel size: acne and
 *   peter-panning both scale with texel size, so a single constant cannot work
 *   across a 40 m and a 600 m cascade.
 *
 * EXPOSURE
 *   `renderer.toneMappingExposure` is metered, not guessed. We estimate scene
 *   luminance from the sun irradiance and the sky's own radiance probes, convert
 *   to EV100, then apply partial adaptation toward the reference (noon) EV so
 *   dusk still LOOKS darker than noon while staying printable. `?exposure=`
 *   pins it manually.
 *
 * IBL
 *   PMREM straight off the sky shader (a cheap low-step twin of it), refreshed
 *   whenever the sky changes and periodically as the clouds drift.
 */

import * as THREE from 'three';
import { CSMShader } from 'three/addons/csm/CSMShader.js';
import { aerialUniforms } from './sky.js';

const CASCADES = 4;

/** View depth (metres) that the cascade split fractions are normalised by. */
const CASCADE_FAR = 520;

/**
 * Shared cascade-break uniform. `UniformsUtils.clone` copies Colors and Vectors
 * but assigns anything else by reference, so a Float32Array injected into
 * `ShaderLib` is genuinely shared by every material in the scene — one write
 * per frame updates all of them.
 */
const cascadeBreaks = new Float32Array(CASCADES * 2);

let csmInstalled = false;

/** Patch three's lighting chunks for CSM. Must run before the first compile. */
function installCascadeShadows() {
  if (csmInstalled) return;
  csmInstalled = true;

  const defines =
    `#define USE_CSM\n` +
    `#define CSM_CASCADES ${CASCADES}\n` +
    `#define CSM_FADE\n` +
    `#define CSM_SHADOW_FAR ${CASCADE_FAR.toFixed(1)}\n`;

  THREE.ShaderChunk.lights_pars_begin = defines + CSMShader.lights_pars_begin;

  // three's CSM normalises view depth with cameraNear/shadowFar uniforms, which
  // would have to be pushed per material. A compile-time constant costs nothing
  // and keeps the whole thing uniform-free apart from the shared break array.
  THREE.ShaderChunk.lights_fragment_begin = CSMShader.lights_fragment_begin.replace(
    'float linearDepth = (vViewPosition.z) / (shadowFar - cameraNear);',
    'float linearDepth = ( vViewPosition.z ) / CSM_SHADOW_FAR;'
  );

  for (const name of Object.keys(THREE.ShaderLib)) {
    const lib = THREE.ShaderLib[name];
    if (!lib || !lib.uniforms || !lib.uniforms.ambientLightColor) continue;
    lib.uniforms.CSM_cascades = { value: cascadeBreaks };
  }
}

installCascadeShadows();

// ---------------------------------------------------------------------------

const _corner = new THREE.Vector3();
const _centre = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _camPos = new THREE.Vector3();
const _camDir = new THREE.Vector3();
const _colour = new THREE.Color();

const WORLD_UP = new THREE.Vector3(0, 1, 0);

/** 4300 K metal-halide, the colour every night circuit is lit with. */
const FLOODLIGHT_COLOUR = new THREE.Color(1.0, 0.93, 0.80);

export class Lighting {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {import('./sky.js').Sky} sky
   */
  constructor(renderer, scene, sky, opts = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.sky = sky;

    this.cascadeCount = CASCADES;
    this.cascadeFar = opts.cascadeFar ?? CASCADE_FAR;
    this.cascadeNear = opts.cascadeNear ?? 2.5;
    this.splitLambda = opts.splitLambda ?? 0.86;
    this.mapSizes = opts.mapSizes ?? [2048, 2048, 2048, 1024];

    /** @type {THREE.DirectionalLight[]} cascade 0 is the tight near shadow. */
    this.cascadeLights = [];
    for (let i = 0; i < CASCADES; i++) {
      const l = new THREE.DirectionalLight(0xffffff, 3.4);
      l.name = `SunCascade${i}`;
      l.castShadow = true;
      l.shadow.mapSize.set(this.mapSizes[i], this.mapSizes[i]);
      l.shadow.camera.near = 1;
      l.shadow.camera.far = 4000;
      l.shadow.bias = -0.00008;
      l.shadow.normalBias = 0.04;
      // three 0.185 folds PCFSoft into PCF, so `radius` is the PCF kernel
      // spread. Near cascades can afford a wider, softer kernel.
      l.shadow.radius = [2.4, 2.0, 1.6, 1.2][i];
      // Cascades are placed by hand every frame; three must not re-fit them.
      l.shadow.autoUpdate = true;
      l.target.position.set(0, 0, 0);
      scene.add(l, l.target);
      this.cascadeLights.push(l);
    }

    /**
     * The key light. Other modules (weather) write `lighting.sun.intensity`;
     * the remaining cascades mirror whatever it holds.
     */
    this.sun = this.cascadeLights[0];

    /** Sky/ground bounce fill. The IBL does most of this; keep it subtle. */
    this.fill = new THREE.HemisphereLight(0x9fc0ff, 0x2a2622, 0.35);
    scene.add(this.fill);

    /**
     * Night race floodlight banks: two cross-lit, non-shadowing directionals.
     * They are added AFTER the cascades so three's uniform packing keeps the
     * shadow-casting lights in the first four slots.
     */
    this.floodlights = [];
    for (let i = 0; i < 2; i++) {
      const l = new THREE.DirectionalLight(0xfff2df, 0);
      l.name = `Floodlight${i}`;
      l.castShadow = false;
      const az = i === 0 ? 2.2 : -1.1;
      l.position.set(Math.sin(az) * 120, 190, Math.cos(az) * 120);
      scene.add(l, l.target);
      this.floodlights.push(l);
    }
    this.floodBoost = 0;

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();

    // Rendered from its own scene so nothing else leaks into the IBL. The mesh
    // shares the sky's uniform objects but compiles at a much lower step count.
    this.envScene = new THREE.Scene();
    this.envScene.add(sky.envMesh);

    this.envRT = null;
    this._focus = new THREE.Vector3();
    this._camera = null;
    this._envDirty = true;
    this._envAge = 1e9;
    this.envRefreshInterval = opts.envRefreshInterval ?? 3.0;
    this.environmentIntensity = opts.environmentIntensity ?? 1.0;

    // -- exposure ----------------------------------------------------------
    //
    // CALIBRATION. `exposureBias` is not a taste knob, it is the constant that
    // makes the metered EV land on the tone map, so it is only meaningful
    // against measured scene radiances. At 15:20 with the sky fixed: asphalt
    // 0.06-0.24, white kerb paint 0.55, sunlit cumulus 0.3-2.8, sun disc 19.
    // An 18% grey in that light is ~0.19, and the ACES fit wants it near 0.21
    // exposed to print as a 0.40 mid-tone — hence ~2.3x at the reference EV.
    //
    // (It was 3.05 while the cloud march was handing the PMREM bake a 20x-too-
    // bright sky; the ambient that inflated made everything look correctly lit
    // at half this exposure. Fixing the sky is what moved this number.)
    this.exposureBias = opts.exposureBias ?? 4.85;
    this.adaptation = opts.adaptation ?? 0.72;   // 1 = full auto-exposure, 0 = fixed
    this.referenceEV = opts.referenceEV ?? 1.35; // metered EV100 of a clear noon
    this.exposureRange = [0.35, 6.0];
    this.exposureOverride = null;

    // -- aerial perspective -------------------------------------------------
    // 1.55 put ~75% haze on a 2 km hill at a low sun, which erased the sky's
    // own colour and left golden hour looking overcast. 0.90 lands nearer the
    // 30-40% a photograph shows at that range, so the distance keeps contrast.
    this.aerialStrength = opts.aerialStrength ?? 0.90;
    this.aerialHeightScale = opts.aerialHeightScale ?? 850;
    this.aerialSunGlow = opts.aerialSunGlow ?? 0.13;

    const q = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
    if (q.has('exposure')) this.exposureOverride = parseFloat(q.get('exposure'));
    if (q.get('csm') === '0') for (const l of this.cascadeLights) l.castShadow = l === this.sun;

    /** Direction the key light comes FROM. The sun by day, the main
     *  floodlight bank at night. */
    this.keyDirection = new THREE.Vector3().copy(sky.sunDirection);
    this._skyBase = this.sun.intensity;    // what the sky alone asks for
    this._weatherScale = 1;                // what weather.js last multiplied it by
    this._lastApplied = this.sun.intensity;

    this._splits = new Float32Array(CASCADES + 1);
    this._computeSplits();
    this.syncToSky();
  }

  /** The camera the cascades are fitted to. Falls back to focus-centred boxes. */
  setCamera(camera) {
    this._camera = camera;
    this._computeSplits();
    return this;
  }

  // -- cascade geometry -----------------------------------------------------

  /**
   * Practical split scheme: a blend of the logarithmic split (which matches
   * perspective texel density) and the uniform split (which stops the near
   * cascade from collapsing to nothing).
   */
  _computeSplits() {
    const n = this.cascadeNear;
    const f = this.cascadeFar;
    const l = this.splitLambda;
    for (let i = 0; i <= CASCADES; i++) {
      const t = i / CASCADES;
      const log = n * Math.pow(f / n, t);
      const uni = n + (f - n) * t;
      this._splits[i] = l * log + (1 - l) * uni;
    }
    this._splits[0] = n;
    this._splits[CASCADES] = f;
    for (let i = 0; i < CASCADES; i++) {
      cascadeBreaks[i * 2] = this._splits[i] / CASCADE_FAR;
      cascadeBreaks[i * 2 + 1] = this._splits[i + 1] / CASCADE_FAR;
    }
    // The first cascade has to start at the camera or the car's own shadow
    // vanishes when the chase camera is close.
    cascadeBreaks[0] = 0;
  }

  /**
   * Bounding sphere of the frustum slice [near, far], in camera space. Its
   * radius depends only on the slice bounds and the lens, never on the camera's
   * orientation — that rotational invariance is what makes the cascade stable.
   */
  _sliceSphere(near, far, out) {
    const cam = this._camera;
    const tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5));
    const k = Math.sqrt(1 + cam.aspect * cam.aspect) * tanV;
    const k2 = k * k;
    let centreZ, radius;
    if (k2 >= (far - near) / (far + near)) {
      centreZ = far;
      radius = far * k;
    } else {
      centreZ = 0.5 * (far + near) * (1 + k2);
      radius = 0.5 * Math.sqrt(
        (far - near) * (far - near) +
        2 * (far * far + near * near) * k2 +
        (far + near) * (far + near) * k2 * k2
      );
    }
    cam.getWorldPosition(_camPos);
    cam.getWorldDirection(_camDir);
    out.copy(_camPos).addScaledVector(_camDir, centreZ);
    return radius;
  }

  /** Ortho half-extent (metres) and how far the light sits back. Legacy API. */
  setCascade(radius, distance) {
    // Interpreted as "the near cascade should cover `radius` metres"; the rest
    // of the split scheme scales with it.
    this.cascadeFar = Math.max(120, radius * 10);
    if (distance) this.cascadeDistance = distance;
    this._computeSplits();
    return this;
  }

  /** Point the cascades at a world position (normally the player car). */
  setShadowFocus(v) {
    this._focus.copy(v);
  }

  // -- sky-driven lighting --------------------------------------------------

  /** Pull sun colour/intensity, fill, floodlights and exposure from the sky. */
  syncToSky() {
    const s = this.sky;
    const i = s.sunIntensity();
    const night = s.uniforms.uNight.value;

    s.sunColour(_colour);
    if (night > 0.01) _colour.lerp(FLOODLIGHT_COLOUR, night);

    // Keep the exact shape of the formula weather.js multiplies, so its writes
    // stay meaningful; the night floodlight bank is added on top of it.
    this._skyBase = 0.35 + 3.6 * i;
    this.floodBoost = night * 3.1;

    // At night the key stops being the sun: a floodlight bank sits high and to
    // one side so the cars still throw the hard, short shadows a night race has.
    if (night > 0.5) {
      const az = THREE.MathUtils.degToRad(s.azimuth + 52);
      this.keyDirection.set(Math.sin(az) * 0.52, 0.85, Math.cos(az) * 0.52).normalize();
    } else {
      this.keyDirection.copy(s.sunDirection);
    }

    for (const l of this.cascadeLights) l.color.copy(_colour);
    this._applyKeyIntensity();

    this.fill.color.copy(s.skyColour()).lerp(FLOODLIGHT_COLOUR, night * 0.8);
    this.fill.groundColor.setRGB(0.10 + 0.06 * i, 0.09 + 0.05 * i, 0.08 + 0.04 * i, THREE.LinearSRGBColorSpace);
    // The IBL already carries the sky; the hemisphere is only a bounce trim by
    // day, but at night it stands in for the stadium's own spill.
    this.fill.intensity = 0.12 + 0.10 * i + night * 0.55;

    for (const l of this.floodlights) l.intensity = night * 1.35;
    for (const l of this.floodlights) l.color.copy(FLOODLIGHT_COLOUR);

    this._envDirty = true;
    this._updateExposure();
    return this;
  }

  _applyKeyIntensity() {
    const key = this._skyBase * this._weatherScale + this.floodBoost;
    for (const l of this.cascadeLights) l.intensity = key;
    this._lastApplied = key;
    this.keyIntensity = key;
  }

  /**
   * Metered exposure. `luminance` here is scene-referred (the same units the
   * sky shader emits), so EV100 is only meaningful up to the calibration in
   * `exposureBias` — but it is consistent, which is the point: every time of
   * day is exposed by the same rule rather than hand-picked.
   */
  _updateExposure() {
    if (this.exposureOverride !== null) {
      this.renderer.toneMappingExposure = this.exposureOverride;
      return;
    }
    const s = this.sky;
    const sunLum = 0.2126 * this.sun.color.r + 0.7152 * this.sun.color.g + 0.0722 * this.sun.color.b;
    const cosGround = Math.max(0, s.sunDirection.y);
    const cosKey = Math.max(0, this.keyDirection.y);
    const direct = (this._skyBase * this._weatherScale) * sunLum * cosGround
      + this.floodBoost * cosKey;
    const ambient = (s.averageLuminance() * this.environmentIntensity + this.fill.intensity) * Math.PI;
    // Reflected luminance off an 18% grey Lambertian ground.
    const sceneLuminance = 0.18 * (direct + ambient) / Math.PI;

    const ev100 = Math.log2(Math.max(sceneLuminance, 1e-5) * 100 / 12.5);
    const target = this.referenceEV + (ev100 - this.referenceEV) * this.adaptation
      - (s.exposureCompensation ?? 0);
    this.ev100 = target;

    const e = this.exposureBias / (1.2 * Math.pow(2, target));
    this.renderer.toneMappingExposure = THREE.MathUtils.clamp(e, this.exposureRange[0], this.exposureRange[1]);
  }

  /** Rebuild the PMREM environment from the sky. */
  refreshEnvironment() {
    const prev = this.envRT;
    this.envRT = this.pmrem.fromScene(this.envScene, 0.0, 0.5, 2000);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = this.environmentIntensity;
    this.scene.background = null; // the sky mesh draws the background
    if (prev) prev.dispose();
    this._envDirty = false;
    this._envAge = 0;
    return this.envRT.texture;
  }

  // -- per-frame ------------------------------------------------------------

  /**
   * @param {number} dt seconds
   * @param {THREE.Vector3} [focus] world point the near cascade should favour
   */
  update(dt, focus) {
    if (focus) this._focus.copy(focus);
    this._envAge += dt;

    // weather.js writes `sun.intensity` directly with its own copy of the
    // `0.35 + 3.6 * sunIntensity()` formula times a cloud-cover scale. Rather
    // than fight it, read back what it asked for AS A SCALE, so the night
    // floodlight bank survives and the rain dimming still works.
    if (Math.abs(this.sun.intensity - this._lastApplied) > 1e-6) {
      this._weatherScale = THREE.MathUtils.clamp(this.sun.intensity / Math.max(this._skyBase, 1e-4), 0, 1.5);
      this._applyKeyIntensity();
      this._updateExposure();
    } else {
      this._applyKeyIntensity();
    }

    this._fitCascades();
    this._updateAerial();

    if (this._envDirty || this._envAge > this.envRefreshInterval) this.refreshEnvironment();
  }

  _fitCascades() {
    const dir = this.keyDirection;

    // Light-space basis. `_fwd` is the direction the light travels.
    _fwd.copy(dir).multiplyScalar(-1).normalize();
    if (Math.abs(_fwd.y) > 0.999) _right.set(1, 0, 0);
    else _right.copy(WORLD_UP).cross(_fwd).normalize();
    _up.copy(_fwd).cross(_right).normalize();

    for (let i = 0; i < CASCADES; i++) {
      const light = this.cascadeLights[i];
      let radius;
      if (this._camera) {
        radius = this._sliceSphere(this._splits[i], this._splits[i + 1], _centre);
      } else {
        radius = this._splits[i + 1];
        _centre.copy(this._focus);
      }

      // Bias the near cascade toward the car so a distant TV camera still gets
      // a crisp shadow under the subject.
      if (i === 0 && this._camera) {
        _tmp.copy(this._focus).sub(_centre);
        if (_tmp.length() < radius * 1.6) _centre.lerp(this._focus, 0.65);
      }

      // Snap the centre to this cascade's shadow texel grid in light space.
      const texel = (radius * 2) / light.shadow.mapSize.x;
      const cx = Math.round(_centre.dot(_right) / texel) * texel;
      const cy = Math.round(_centre.dot(_up) / texel) * texel;
      const cz = _centre.dot(_fwd);
      _centre.copy(_right).multiplyScalar(cx)
        .addScaledVector(_up, cy)
        .addScaledVector(_fwd, cz);

      const back = radius * 3.0 + 260;
      light.position.copy(_centre).addScaledVector(dir, back);
      light.target.position.copy(_centre);
      light.target.updateMatrixWorld();

      const c = light.shadow.camera;
      if (c.right !== radius || c.far !== back + radius * 2) {
        c.left = -radius; c.right = radius;
        c.top = radius; c.bottom = -radius;
        c.near = 1;
        c.far = back + radius * 2;
        c.updateProjectionMatrix();
      }
      // Acne and peter-panning both scale with the world size of a texel, so
      // the offset has to as well.
      light.shadow.normalBias = Math.max(0.02, texel * 1.35);
      light.shadow.bias = -0.6e-4 * (radius / 40);
    }
  }

  /** Push the sky's radiance probes into the shared aerial-perspective uniforms. */
  _updateAerial() {
    const s = this.sky;
    const k = s.uniforms.uIntensity.value;
    const d = s.sunDirection;
    aerialUniforms.sunDir[0] = d.x;
    aerialUniforms.sunDir[1] = d.y;
    aerialUniforms.sunDir[2] = d.z;

    const z = s.zenithRadiance, h = s.horizonRadiance, g = s.sunHazeRadiance;
    aerialUniforms.zenith[0] = z.r * k; aerialUniforms.zenith[1] = z.g * k; aerialUniforms.zenith[2] = z.b * k;
    aerialUniforms.horizon[0] = h.r * k; aerialUniforms.horizon[1] = h.g * k; aerialUniforms.horizon[2] = h.b * k;
    aerialUniforms.sunHaze[0] = g.r * k; aerialUniforms.sunHaze[1] = g.g * k; aerialUniforms.sunHaze[2] = g.b * k;

    aerialUniforms.params[0] = this.aerialStrength;
    aerialUniforms.params[1] = this.aerialHeightScale;
    aerialUniforms.params[2] = this.aerialSunGlow * Math.max(0, d.y + 0.12);
    aerialUniforms.params[3] = 1;
  }

  setEnvironmentIntensity(v) {
    this.environmentIntensity = v;
    this.scene.environmentIntensity = v;
  }

  dispose() {
    if (this.envRT) this.envRT.dispose();
    this.pmrem.dispose();
  }
}
