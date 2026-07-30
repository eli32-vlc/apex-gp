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
 *   grid in light space, so the shadow edges do not crawl while driving.
 *
 *   THE CASCADE LADDER IS SIZED IN SCREEN PIXELS, NOT IN METRES. A cascade is
 *   only useful if its world texel is about the size of a screen pixel at the
 *   NEAR edge of its own depth band; a pixel at distance d subtends
 *   `d * fovY / height` metres, so the ladder is tuned until
 *   `2 * radius / mapSize` is ~2 screen pixels at `splits[i]` for every i.
 *   That is what `CASCADE_FAR` and `splitLambda` are for. The old 520 m far
 *   plane with lambda 0.86 produced radii of 18/42/108/327 m — the two outer
 *   cascades had 10 cm and 64 cm texels, and since the normal offset has to
 *   scale with the texel, they carried 14 cm and 86 cm of normal bias. A 14 cm
 *   normal offset slides a tyre's contact shadow clean off its contact patch,
 *   which is why the grid photographed with no contact shadows at all: the
 *   shadows were being computed, sampled and applied correctly, they were just
 *   peter-panned out from under every car. The cap is now 5 cm, hard.
 *
 *   Bias discipline: `shadow.bias` is in NORMALISED depth, so its world meaning
 *   is `bias * (far - near)`. It therefore has to be divided by the cascade's
 *   own depth range or it means something different in every cascade. Ortho
 *   shadow depth is linear and the map is a native 24-bit DepthTexture, so a
 *   500 m range costs nothing in precision — but it does silently rescale the
 *   bias, which is the part that actually bit.
 *
 *   Casters are rendered DOUBLE SIDED (`_applyShadowSide`). three's default is
 *   back faces only, which writes the BOTTOM of a tyre for its own contact patch
 *   and drops every one-sided aero surface out of the map entirely. See the note
 *   on that method — it is half of why contact shadows were missing.
 *
 *   `?csmdbg=1` paints which cascade each pixel selected, `?csmdbg=2` paints the
 *   shadow test itself (red = lit, blue = shadowed). Both patch the chunk at
 *   install time and cost nothing when the flag is absent. Use them before
 *   believing anything about this file: the failure that produced a shadowless
 *   grid looked identical to "shadows are broken" and was in fact a 14 cm normal
 *   offset plus back-face-only casters.
 *
 * SUN / SKY RATIO
 *   `sunBoost` sets how much of the total illuminance is direct. It is a look
 *   AND a correctness knob — a shadow can only ever be as deep as the fraction of
 *   light the key carries. See the block where it is declared for the measurement.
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

/**
 * View depth (metres) the cascade ladder spans. **Baked into the shader** as
 * `CSM_SHADOW_FAR`, so the CPU-side splits MUST be normalised by this exact
 * number or the fragment shader picks a different cascade than the one the CPU
 * fitted. Shortening it is the single biggest lever on shadow sharpness (it
 * shrinks every cascade radius), at the cost of shadows fading out past it —
 * 260 m is where a car is ~25 px tall and its shadow is a smudge anyway.
 */
const CASCADE_FAR = 260;

/**
 * Hard ceiling on the normal offset, metres. An F1 floor sits ~40 mm off the
 * tarmac; anything near that detaches the contact shadow, so this is a
 * correctness limit and not a taste knob.
 */
const MAX_NORMAL_BIAS = 0.05;

/**
 * Metres of light-space headroom in front of each cascade box, so a caster that
 * is ABOVE the box (grandstand roof, gantry, floodlight pylon, tree) is still
 * inside the shadow frustum and still throws its shadow into the box. Measured
 * along the light axis, so it is divided by the sun's elevation sine.
 */
const CASTER_HEADROOM = 150;

/**
 * Shared cascade-break uniform. `UniformsUtils.clone` copies Colors and Vectors
 * but assigns anything else by reference, so a Float32Array injected into
 * `ShaderLib` is genuinely shared by every material in the scene — one write
 * per frame updates all of them.
 */
const cascadeBreaks = new Float32Array(CASCADES * 2);

let csmInstalled = false;

/** `?csmdbg=1` paints the selected cascade, `=2` paints the shadow test. */
const CSM_DEBUG = (() => {
  if (typeof location === 'undefined') return 0;
  const v = new URLSearchParams(location.search).get('csmdbg');
  return v ? parseInt(v, 10) : 0;
})();

/** The shadow lookup, verbatim from `CSMShader.lights_fragment_begin`. */
const SHADOW_CALL =
  'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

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
  let frag = CSMShader.lights_fragment_begin.replace(
    'float linearDepth = (vViewPosition.z) / (shadowFar - cameraNear);',
    'float linearDepth = ( vViewPosition.z ) / CSM_SHADOW_FAR;'
  );

  if (CSM_DEBUG) {
    if (frag.indexOf(SHADOW_CALL) < 0) console.warn('lighting: CSM debug patch missed the shadow call');
    const dbg = CSM_DEBUG === 1
      // Cascade selection: 0 = red, 1 = green, 2 = blue, 3 = white.
      ? 'directLight.color = 3.0 * vec3( UNROLLED_LOOP_INDEX == 0 || UNROLLED_LOOP_INDEX == 3 ? 1.0 : 0.0, UNROLLED_LOOP_INDEX == 1 || UNROLLED_LOOP_INDEX == 3 ? 1.0 : 0.0, UNROLLED_LOOP_INDEX == 2 || UNROLLED_LOOP_INDEX == 3 ? 1.0 : 0.0 );'
      // Shadow test: red = lit, blue = shadowed.
      : 'float csmDbg = ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;\n' +
        'directLight.color = 3.0 * vec3( csmDbg, 0.0, 1.0 - csmDbg );';
    frag = frag.split(SHADOW_CALL).join(dbg);
  }

  THREE.ShaderChunk.lights_fragment_begin = frag;

  for (const name of Object.keys(THREE.ShaderLib)) {
    const lib = THREE.ShaderLib[name];
    if (!lib || !lib.uniforms || !lib.uniforms.ambientLightColor) continue;
    lib.uniforms.CSM_cascades = { value: cascadeBreaks };
  }
}

installCascadeShadows();

// ---------------------------------------------------------------------------

const _centre = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _camPos = new THREE.Vector3();
const _tmpFocus = new THREE.Vector3();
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
    // Never larger than CASCADE_FAR: that constant is compiled into the shader.
    this.cascadeFar = Math.min(opts.cascadeFar ?? CASCADE_FAR, CASCADE_FAR);
    this.cascadeNear = opts.cascadeNear ?? 1.2;
    // 0.92 is nearly a pure logarithmic split. The uniform term only exists to
    // stop cascade 0 collapsing; at 0.86 it dominated and pushed the first
    // break out to 27 m, which is why cascade 1 had to cover 27-68 m at a 42 m
    // radius. See the ladder note in the file header.
    this.splitLambda = opts.splitLambda ?? 0.92;
    // Resolution is the ONLY lever left on shadow sharpness once the ladder is
    // right: the texel-to-pixel ratio at a cascade's near edge is set by the
    // split ratio r = (far/near)^(1/N), and with four cascades over 1.2..260 m
    // that r is ~2.9 no matter how the splits are arranged — which is 2.6-3.1
    // screen pixels per shadow texel at 2048. Doubling the three cascades that
    // cover 0-78 m (where the subject lives in every shot but `wide`) takes
    // that to ~1.4 px, which is the difference between a soft grey bruise and a
    // contact shadow. The far cascade stays at 2048: at 78 m+ a car is 25 px
    // tall and 1.6 px of penumbra is free.
    //
    // MEASURED COST, `chase` and `grid` at 1600x900 on an M3 Max with a
    // readPixels stall around each batch so the GPU is actually drained:
    // 4096/4096/4096/2048 = 21.3 / 24.7 ms, 2048 x4 = 20.7 / 24.1 ms, whole
    // shadow pass removed = 21.3 ms on `grid`. So the upgrade is ~0.6-1.0 ms and
    // the entire cascade pass is ~3 ms. If the frame needs that back, this is a
    // one-line constructor option — pass `mapSizes: [2048, 2048, 2048, 2048]`.
    this.mapSizes = opts.mapSizes ?? [4096, 4096, 4096, 2048];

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
      l.shadow.normalBias = 0.02;
      // three 0.185 folds PCFSoft into PCF, so `radius` is the PCF kernel
      // spread IN TEXELS over a 5-tap Vogel disk. The ladder is already tuned
      // so one texel is ~2 screen pixels, so anything over ~1.6 turns a contact
      // shadow into a bruise. The sun's own penumbra is ~1 cm per metre of gap,
      // i.e. a contact shadow is nearly hard — keep the kernel tight.
      l.shadow.radius = [1.3, 1.2, 1.1, 1.0][i];
      // Placement is ours, but the MAP still has to be re-rendered every frame.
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

    // -- SUN / SKY RATIO ----------------------------------------------------
    //
    // This is the number that decides whether a shadow READS. Measured off the
    // `grid` frame before this existed: sunlit tarmac 0.078 display-linear,
    // the same tarmac with the key at zero 0.026 — a 3.0:1 ratio, so a perfect
    // shadow could only ever be 1.6 stops down. A clear sky at 49 deg of
    // elevation puts ~610 W/m^2 of direct on the horizontal against ~110 of sky
    // diffuse, i.e. 6.5:1, which is 2.7 stops. The shadows were correct and
    // simply had nothing to bite on.
    //
    // The IBL is NOT what is wrong: the sky's radiance is calibrated (see the
    // cloud note in the contract) and halving `environmentIntensity` would gut
    // every car's specular. The key light is what was light. `_skyBase` cannot
    // change (weather.js round-trips through it), so the boost lives here and
    // is applied on the way out of `_applyKeyIntensity`.
    //
    // The exposure meter sees the boost too, so ~72% of it is given straight
    // back as a lower exposure (`adaptation`): the frame keeps its mid-tone and
    // gains contrast, which is exactly the trade wanted. Re-measured on `chase`
    // (which looks into the sun) for clipping after every change to this.
    this.sunBoost = opts.sunBoost ?? 1.85;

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
    // NORMALISE BY THE SHADER'S CONSTANT, not by `this.cascadeFar`. The shader
    // computes `linearDepth = viewZ / CSM_SHADOW_FAR` with CSM_SHADOW_FAR baked
    // at install time; using the instance field here (which `setCascade` can
    // change) would silently shift every break and select a cascade the CPU
    // never fitted.
    for (let i = 0; i < CASCADES; i++) {
      cascadeBreaks[i * 2] = this._splits[i] / CASCADE_FAR;
      cascadeBreaks[i * 2 + 1] = this._splits[i + 1] / CASCADE_FAR;
    }
    // The first cascade has to start at the camera or the car's own shadow
    // vanishes when the chase camera is close.
    cascadeBreaks[0] = 0;
    // The last cascade is the shader's catch-all (`|| i == CSM_CASCADES - 1`),
    // and its CSM_FADE ramp is derived from this edge. It must read 1.0 or the
    // fade-out band sits somewhere other than the far end of the ladder.
    cascadeBreaks[CASCADES * 2 - 1] = 1;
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
    // of the split scheme scales with it. Clamped to CASCADE_FAR because that
    // number is compiled into the shader.
    this.cascadeFar = THREE.MathUtils.clamp(radius * 10, 90, CASCADE_FAR);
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

  /**
   * `_skyBase` has to keep the literal shape `0.35 + 3.6 * sunIntensity()`
   * because `weather.js` writes its own copy of it into `sun.intensity` and
   * `update()` divides by `_skyBase` to recover the cloud scale. `sunBoost` is
   * therefore applied on the way OUT and never folded into `_skyBase` — that
   * keeps the weather read-back exact while letting the key light carry a
   * physical share of the total illuminance.
   */
  _applyKeyIntensity() {
    const key = this._skyBase * this._weatherScale * this.sunBoost + this.floodBoost;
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
    const direct = (this._skyBase * this._weatherScale * this.sunBoost) * sunLum * cosGround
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

    this._applyShadowSide();
    this._fitCascades();
    this._updateAerial();

    if (this._envDirty || this._envAge > this.envRefreshInterval) this.refreshEnvironment();
  }

  /**
   * SHADOW-CASTING FACE POLICY — the other half of the missing contact shadow.
   *
   * `WebGLShadowMap` renders casters with `shadowSide[material.side]`, which for
   * a FrontSide material is **BackSide**. That default exists to hide acne on
   * closed meshes without any bias, and it costs two things this game cannot
   * afford:
   *
   *   1. A tyre resting on tarmac. Back faces only, so the depth written for the
   *      contact patch is the BOTTOM of the tyre — coincident with the ground it
   *      is standing on. Any bias at all then declares the ground unoccluded, so
   *      a wheel never gets a contact patch no matter how the cascade is fitted.
   *   2. Thin single-sided aero. A floor plank, a front-wing element or an
   *      endplate has no back face toward the sun, so it is culled out of the
   *      shadow map entirely and casts NOTHING. That is the missing "dark wedge
   *      under the floor".
   *
   * `DoubleSide` writes the nearest surface along the light ray, which is what a
   * shadow map is supposed to contain: correct for closed bodywork, correct for
   * a one-sided plate, and correct for a tyre (the tread, 0.72 m up). The acne
   * it re-exposes is exactly what the normal offset above is for.
   *
   * `shadowSide` is read ONLY by the shadow pass, so this cannot change how any
   * material looks in the beauty pass — it is a shadow policy, not a look edit,
   * which is why it belongs here and not in the nine files that own materials.
   * Re-run periodically because weather, particles and the front end all create
   * materials after boot; `_shadowSideSeen` keeps it to a no-op walk.
   */
  _applyShadowSide() {
    this._shadowSideAge = (this._shadowSideAge ?? 1e9) + 1;
    if (this._shadowSideAge < 45) return;
    this._shadowSideAge = 0;
    if (!this._shadowSideSeen) this._shadowSideSeen = new WeakSet();
    const seen = this._shadowSideSeen;
    this.scene.traverse((o) => {
      if (!o.castShadow || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m || seen.has(m)) continue;
        seen.add(m);
        if (m.shadowSide === null || m.shadowSide === undefined) m.shadowSide = THREE.DoubleSide;
      }
    });
  }

  _fitCascades() {
    const dir = this.keyDirection;

    // Light-space basis. `_fwd` is the direction the light travels.
    _fwd.copy(dir).multiplyScalar(-1).normalize();
    if (Math.abs(_fwd.y) > 0.999) _right.set(1, 0, 0);
    else _right.copy(WORLD_UP).cross(_fwd).normalize();
    _up.copy(_fwd).cross(_right).normalize();

    // Light-space headroom, so a caster above a box still reaches into it. At a
    // low sun the same vertical clearance needs a much longer run along the
    // light axis, hence the division by the elevation sine.
    const head = THREE.MathUtils.clamp(CASTER_HEADROOM / Math.max(dir.y, 0.10), 170, 1400);

    // Slope proxy for the depth bias. The dominant receiver in a racing game is
    // the ground, and a horizontal plane lit from elevation e has a shadow-map
    // depth gradient of cot(e) metres per metre. three's `getShadow` has no
    // access to ddx/ddy of depth, so a real slope-scaled bias is not available;
    // the light's own elevation is a very good stand-in, and it is what stops a
    // golden-hour frame from speckling. Capped at 4 so a sunrise cannot bias the
    // shadow off the car.
    const slope = Math.min(4.0, Math.sqrt(Math.max(0, 1 - dir.y * dir.y)) / Math.max(dir.y, 0.15));

    let bestFocusSlack = Infinity;

    for (let i = 0; i < CASCADES; i++) {
      const light = this.cascadeLights[i];
      let radius;
      if (this._camera) {
        radius = this._sliceSphere(this._splits[i], this._splits[i + 1], _centre);
      } else {
        radius = this._splits[i + 1];
        _centre.copy(this._focus);
      }

      // NO per-cascade offset along the view vector beyond the slice sphere's
      // own centre. An earlier version lerped cascade 0 65% of the way toward
      // the focus, which moved the box out from under the depth band the shader
      // selects it for — pixels in band 0 landed outside box 0 and came back
      // unshadowed. The frustum-slice sphere IS the correct centre; if the
      // subject needs a tighter cascade the answer is a shorter ladder, not a
      // displaced box.

      // Snap the centre to this cascade's shadow texel grid in light space.
      const texel = (radius * 2) / light.shadow.mapSize.x;
      const cx = Math.round(_centre.dot(_right) / texel) * texel;
      const cy = Math.round(_centre.dot(_up) / texel) * texel;
      const cz = _centre.dot(_fwd);
      _centre.copy(_right).multiplyScalar(cx)
        .addScaledVector(_up, cy)
        .addScaledVector(_fwd, cz);

      const back = radius + head;
      light.position.copy(_centre).addScaledVector(dir, back);
      light.target.position.copy(_centre);
      light.target.updateMatrixWorld();

      const c = light.shadow.camera;
      const far = back + radius;
      if (c.right !== radius || c.far !== far) {
        c.left = -radius; c.right = radius;
        c.top = radius; c.bottom = -radius;
        // Ortho depth is linear and the map is a native 24-bit DepthTexture, so
        // this range is about bias sanity, not precision: `shadow.bias` is in
        // normalised depth and is divided by it below.
        c.near = 1;
        c.far = far;
        c.updateProjectionMatrix();
      }

      // Acne scales with the world size of a texel, so the normal offset has to
      // — but ONLY up to the point where it starts sliding contact shadows off
      // their contact patches. Past MAX_NORMAL_BIAS the depth bias carries it.
      light.shadow.normalBias = Math.min(MAX_NORMAL_BIAS, Math.max(0.006, texel));
      // Depth bias as a WORLD offset, then converted into this cascade's own
      // normalised depth — `shadow.bias` is added to a [0,1] coordinate, so the
      // same literal means 3 cm in one cascade and 50 cm in another unless it is
      // divided by the range. Sized to just cover the depth error the PCF kernel
      // reaches across on a ground plane (kernel radius x texel x cot(elevation)).
      const worldBias = (light.shadow.radius + 0.5) * texel * slope + 0.006;
      light.shadow.bias = -worldBias / (far - c.near);

      if (this._camera) {
        // Test the focus against the cascade's actual ORTHO BOX, not against the
        // slice sphere. The box is `radius` half-extents across light-space
        // right/up but spans `back +- radius` along the light axis, so a sphere
        // test reports a miss for a subject that is comfortably inside the
        // frustum — which is why a plain chase lap spammed the console with
        // "0.1 m outside every cascade box" while the shadow was rendering fine.
        _tmpFocus.subVectors(this._focus, _centre);
        const slack = Math.max(
          Math.abs(_tmpFocus.dot(_right)) - radius,
          Math.abs(_tmpFocus.dot(_up)) - radius,
          Math.abs(_tmpFocus.dot(_fwd)) - radius
        );
        if (slack < bestFocusSlack) bestFocusSlack = slack;
      }
    }

    // Debug assert: the shadow focus must lie INSIDE some cascade's box, or the
    // subject is being shadowed by nothing. (Asserting that a cascade is
    // CENTRED on the focus would be wrong — a cascaded map deliberately marches
    // its boxes down the view vector; what matters is coverage.)
    if (bestFocusSlack > 0) {
      this._focusMissAge = (this._focusMissAge ?? 0) + 1;
      if (this._focusMissAge % 120 === 1) {
        console.warn(
          `lighting: shadow focus is ${bestFocusSlack.toFixed(1)} m outside every cascade box ` +
          `(focus ${this._focus.x.toFixed(0)},${this._focus.y.toFixed(0)},${this._focus.z.toFixed(0)})`
        );
      }
    } else {
      this._focusMissAge = 0;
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
