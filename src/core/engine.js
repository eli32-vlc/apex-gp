/**
 * APEX GP — engine core.
 *
 * Owns the renderer, the scene, the fixed-timestep simulation loop and the
 * `window.__APEX__` capture contract. Every other subsystem is constructed
 * here and wired through explicit references — there is no global service
 * locator, so a specialist can always follow the data.
 *
 * SIMULATION MODEL
 *   Physics, AI and the race session run at a FIXED 1/60 s step. Rendering runs
 *   as fast as the display allows and interpolates the leftover accumulator, so
 *   the sim is frame-rate independent and captures are byte-reproducible.
 *
 * CAPTURE CONTRACT (implemented exactly as tools/shot.mjs expects)
 *   window.__APEX__ = {
 *     ready,                          true once sky, IBL and all assets exist
 *     pause(),                        stops rAF; frames become manual
 *     capture(shotName, frameIndex),  async; poses camera + sim deterministically
 *     renderFrame(i),                 advances the sim by exactly 1/60 and renders
 *     settle(),                       async; awaits PMREM + shader compilation
 *   }
 *
 * SHOT NAMES: chase, cockpit, tv, beauty, wide, grid, wheel, front, hud
 */

import * as THREE from 'three';

import { assets } from './assets.js';
import { Input } from './input.js';
import { Sky } from '../render/sky.js';
import { Lighting } from '../render/lighting.js';
import { PostFX } from '../render/postfx.js';
import { Circuit } from '../track/circuit.js';
import { Environment } from '../track/environment.js';
import { OpponentField, AIDriver } from '../ai/opponents.js';
import { fullGrid } from '../car/livery.js';
import { CameraRig } from '../camera/cameras.js';
import { HUD } from '../hud/hud.js';
import { Particles } from '../fx/particles.js';
import { EngineAudio } from '../audio/engine.js';
import { Weather } from '../weather/weather.js';
import { RaceSession } from '../game/race.js';
import { clamp } from './rng.js';

export const FIXED_DT = 1 / 60;

/** Module-level scratch — nothing on the per-frame path may allocate. */
const _camVel = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _tmp = new THREE.Vector3();

/**
 * Camera modes that are bolted to the car. These get onboard-footage treatment
 * (long shutter, vanishing-point smear); everything else is a broadcast camera.
 */
const ONBOARD_MODES = new Set(['chase', 'cockpit', 'halo', 'bumper']);

export class Engine {
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = opts;
    this.running = false;
    this.frozen = false;
    this.accumulator = 0;
    this.simTime = 0;
    this.frame = 0;
    this.lastTime = 0;
    this.captureShot = null;

    this.stats = { fps: 0, drawCalls: 0, triangles: 0, simMs: 0, renderMs: 0 };
    this._fpsSamples = [];
    /** Previous frame's camera position — the motion-blur / TAA cut detector. */
    this._prevCamPos = new THREE.Vector3();
    this._camCut = true;
  }

  // -- setup ---------------------------------------------------------------

  async init() {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;

    this.renderer = new THREE.WebGLRenderer({
      antialias: false,             // SMAA in the post stack does this better
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
      alpha: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.opts.maxPixelRatio ?? 2));
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // TONE MAPPING IS OWNED BY PostFX, NOWHERE ELSE.
    //
    // Every pass in the post stack renders into a render target, and three only
    // applies `renderer.toneMapping` / `outputColorSpace` when drawing to the
    // canvas — so leaving ACESFilmic here did nothing for the normal path but
    // silently double tone-mapped anything that ever drew straight to screen.
    // `postfx.js` runs the single ACES fit and the single sRGB encode, on
    // scene-referred linear values, after applying the exposure below exactly
    // once. `toneMappingExposure` survives purely as the shared scalar that
    // `lighting.js` meters into and `postfx.js` reads.
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    // PCFSoftShadowMap is deprecated in three r185 — it warns once and then
    // silently falls back to PCFShadowMap anyway. `lighting.js` runs its own
    // cascaded PCSS kernel, so the built-in filter choice is cosmetic; asking
    // for the mode we actually get keeps the console clean.
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    this.renderer.info.autoReset = false;
    this.container.appendChild(this.renderer.domElement);
    assets.attachRenderer(this.renderer);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(60, width / height, 0.25, 6000);
    this.camera.position.set(0, 3, 10);

    // --- sky + lighting -----------------------------------------------------
    this.sky = new Sky({ timeOfDay: this.opts.timeOfDay ?? 15.2, cloudCoverage: 0.40 });
    this.scene.add(this.sky.mesh);
    this.lighting = new Lighting(this.renderer, this.scene, this.sky, { shadowRadius: 52 });
    this.lighting.setCamera(this.camera);   // cascaded shadows are fitted to the view frustum
    this.lighting.refreshEnvironment();

    this.scene.fog = new THREE.FogExp2(0x9fb6cf, 0.00085);

    // --- world --------------------------------------------------------------
    this.circuit = new Circuit();
    this.circuit.build();
    this.scene.add(this.circuit.group);

    this.environment = new Environment(this.circuit, { detail: this.opts.detail ?? 'high' });
    this.scene.add(this.environment.build());

    // --- cars ---------------------------------------------------------------
    this.entries = fullGrid();
    this.field = new OpponentField({
      circuit: this.circuit,
      scene: this.scene,
      entries: this.entries,
      playerIndex: 0,
    });
    this.player = this.field.player;

    // --- systems ------------------------------------------------------------
    this.input = new Input(window);
    this.rig = new CameraRig(this.camera, { circuit: this.circuit });
    this.rig.follow({
      position: this.player.vehicle.position,
      quaternion: this.player.vehicle.quaternion,
      speed: 0,
      telemetry: this.player.vehicle.telemetry,
    });
    this.rig.setMode('chase');

    this.hud = new HUD(this.container, { circuit: this.circuit });
    this.hud.resize(width, height, Math.min(window.devicePixelRatio || 1, 2));

    this.particles = new Particles(this.scene);
    this.particles.setViewport(height, this.camera.fov);
    this.audio = new EngineAudio();
    this.audio.attachPlayer(this.player.vehicle);

    this.weather = new Weather({
      sky: this.sky,
      lighting: this.lighting,
      circuit: this.circuit,
      scene: this.scene,
      camera: this.camera,
      rig: this.rig,
      particles: this.particles,
      carMaterials: this.field.cars.map((c) => c.model.materials),
      trackMaterial: assets.items.get('mat:track/asphalt'),
    });
    this.weather.setState(this.opts.weather ?? 'dry', { immediate: true });

    // Audio needs the world to spatialise opponents, occlude behind stands and
    // pick the cockpit/TV mix. Everything it reads is read-only.
    this.audio.attachWorld({
      camera: this.camera,
      rig: this.rig,
      field: this.field,
      circuit: this.circuit,
      environment: this.environment,
      weather: this.weather,
    });

    // Grip from the weather system feeds straight into the tyre model.
    for (const c of this.field.cars) {
      const v = c.vehicle;
      v.surfaceProbe = () => ({ grip: this.weather.gripAt(v.trackS, v.trackLateral) });
    }

    this.session = new RaceSession({
      circuit: this.circuit,
      cars: this.field.cars,
      totalLaps: this.opts.laps ?? 12,
      playerIndex: 0,
    });
    // DEFAULT BOOT GOES STRAIGHT TO THE LIGHTS.
    //
    // `session.start()` arms a full grand prix including the choreographed
    // formation lap. That is exactly right when the front end asks for it — but
    // it is the wrong default for a bare boot (a capture, `?ui=0`, or anyone who
    // just loads the page and presses a key), because for the ~29 s of the
    // formation lap race control poses every car with `_kinematic()` and the
    // player's steering, throttle and brake are silently discarded. Measured:
    // holding throttle + left during formation produced `controls.throttle 0.22,
    // controls.steer 0` — the game looked broken. Skip it; `RaceFrontEnd`
    // re-arms whatever session the player actually picks.
    this.session.beginSession('race', { lights: true, formation: false });

    // Start the field rolling so the first frames are not a standing start.
    for (const c of this.field.cars) {
      const slot = this.circuit.gridSlot(c.index);
      c.vehicle.reset({ s: slot.s, lateral: slot.lateral, speed: 0 });
    }

    // --- post ----------------------------------------------------------------
    this.postfx = new PostFX(this.renderer, this.scene, this.camera, { msaa: 0 });
    // FX hook: soft-particle depth fade reads the GTAO G-buffer; heat haze needs
    // the renderer to blit the framebuffer.
    this.particles.attachRenderer(this.renderer, this.camera, this.postfx);
    this._applyDebugFlags();

    this._bindEvents();
    this._installCaptureAPI();

    // First render primes shader compilation before we say ready.
    this.field.syncModels();
    this.rig.snap();
    this.rig.update(FIXED_DT);
    await this.settle();

    this.ready = true;
    window.__APEX__.ready = true;
    return this;
  }

  /**
   * Query-string overrides for isolating a subsystem while debugging, e.g.
   *   ?fx=0        bypass the whole post stack (raw render)
   *   ?ao=0&bloom=0&look=0&smaa=0&dof=1
   *   ?env=0.4     scale the IBL intensity
   *   ?exposure=1.2
   */
  _applyDebugFlags() {
    const q = new URLSearchParams(location.search);
    if (!q.toString()) return;
    const num = (k, d) => (q.has(k) ? parseFloat(q.get(k)) : d);
    if (q.get('fx') === '0') {
      for (const name of ['ao', 'dof', 'bloom', 'smaa', 'look', 'preGrade']) this.postfx.enable(name, false);
    }
    for (const name of ['ao', 'dof', 'bloom', 'smaa', 'look', 'preGrade']) {
      if (q.has(name)) this.postfx.enable(name, q.get(name) !== '0');
    }
    if (q.has('env')) this.lighting.setEnvironmentIntensity(num('env', 1));
    if (q.has('exposure')) this.renderer.toneMappingExposure = num('exposure', 0.95);
    if (q.has('fog') && q.get('fog') === '0') this.scene.fog = null;
    // `?weather=heavyRain` — pins the weather state for the live game AND for
    // every capture shot (see `capture()`), so the wet look can be reviewed.
    if (q.has('weather')) {
      this._weatherFlag = q.get('weather');
      this.weather.setState(this._weatherFlag, { immediate: true });
    }
  }

  _bindEvents() {
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);

    this.input.on('camera', () => { this.rig.cycleMode(); this._camCut = true; });
    this.input.on('reset', () => {
      const v = this.player.vehicle;
      v.reset({ s: v.trackS, lateral: this.circuit.racingLineOffset(v.trackS), speed: Math.min(v.speed, 40) });
      this.rig.snap();
      this._camCut = true;
      this.particles.reset();
    });
    const kick = () => this.audio.resume();
    window.addEventListener('pointerdown', kick, { once: true });
    window.addEventListener('keydown', kick, { once: true });
  }

  resize() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.postfx.setSize(w, h);
    this.particles.setViewport(h, this.camera.fov);
    this.hud.resize(w, h, Math.min(window.devicePixelRatio || 1, 2));
  }

  // -- simulation ----------------------------------------------------------

  /** One fixed physics/AI/session step. */
  step(dt) {
    const t0 = performance.now();

    this.input.update(dt);
    const player = this.player.vehicle;

    if (!this.captureShot || this.captureAutoDrive) {
      // The player car is driven by the AI unless a human is providing input.
      const s = this.input.state;
      const humanActive = Math.abs(s.steer) > 0.02 || s.throttle > 0.02 || s.brake > 0.02;
      if (humanActive) {
        player.setControls({
          steer: s.steer, throttle: s.throttle, brake: s.brake,
          // The clutch pedal was collected by `input.js` and then dropped on the
          // floor here, so `vehicle.controls.clutch` was permanently undefined
          // and a clutch start was impossible.
          clutch: s.clutch ?? 0,
          drs: s.drs, ers: s.ers,
          autoGearbox: true,
        });
        player.drsActive = s.drs && !!this.circuit.drsZoneAt(player.trackS);
        player.drsAvailable = !!this.circuit.drsZoneAt(player.trackS);
        this._autopilot = false;
      } else if (!this._autopilot) {
        this._autopilot = true;
      }
      if (this._autopilot) this._driveAutopilot(dt);
    }

    this.input.endFrame();

    this.field.update(dt);
    this.session.update(dt);
    this.weather.update(dt, this.field.cars, player.position);

    for (const c of this.field.cars) this.particles.driveFromCar(c, dt, this.weather.wetness);
    this.particles.update(dt);

    this.simTime += dt;
    this.stats.simMs = performance.now() - t0;
  }

  /**
   * Attract-mode driver for the player car. The same AI the opponents use, so
   * the game is always showing a convincing lap even with no input — which is
   * also what makes the capture shots reproducible.
   */
  _driveAutopilot(dt) {
    if (!this._autoDriver) {
      this._autoDriver = new AIDriver({
        vehicle: this.player.vehicle,
        circuit: this.circuit,
        profile: this.field.profile,
        skill: 0.985,
        seed: 999,
        name: 'PLAYER',
      });
    }
    this._autoDriver.update(dt, this.field.cars.map((c) => c.vehicle));
  }

  /** Per-render-frame visual updates (interpolation-friendly, no physics). */
  updateVisuals(dt) {
    const player = this.player.vehicle;

    this.field.syncModels();
    this.sky.update(dt);
    this.environment.update(dt);

    // ORDER IS LOAD BEARING. `rig.update()` is what writes camera position,
    // orientation and FOV, and `lighting.update()` fits its shadow cascades to
    // the camera FRUSTUM (`lighting.setCamera` in init). Metering the cascades
    // before the camera has moved fits them to last frame's view, which at
    // racing pace walks the near cascade ~1.5 m behind the car every frame and
    // pops geometry in at the cascade edge. Camera first, then lighting.
    this.rig.target.speed = player.speed;
    this.rig.update(dt);
    // A staged static shot owns the camera outright. It has to be applied HERE,
    // before anything reads the camera back, not after updateVisuals: the shadow
    // cascades, the sun-flare projection, the DOF focus and the motion-blur
    // vanishing point are all camera-derived, and fitting them to the rig pose
    // that `_applyShotCamera` is about to overwrite is why `grid`, `wheel` and
    // `front` were lit with the previous shot's shadow cascade.
    if (this._staticCam) this._applyShotCamera();

    // LONG LENS => SHALLOW DEPTH OF FIELD, and for `tv` that is not a garnish.
    // A world-feed corner camera is a 60-100x box lens shot wide open, so the
    // catch fence twenty metres in front of it and the skyline behind it are
    // both far outside the depth of field. That is the entire reason a real
    // broadcast frame reads *through* a debris fence; render it in focus and the
    // fence is a hard black lattice across the bottom of the shot.
    if (!this.captureShot) {
      const longLens = this.rig.mode === 'tv';
      const dof = this.postfx.settings.dof;
      if (dof.enabled !== longLens) {
        dof.enabled = longLens;
        dof.aperture = 0.0009;
        dof.maxblur = 0.007;
      }
    }
    // `rig.focusDistance` is the live subject distance (documented read-back).
    // A rig-driven DOF shot has to track it every frame or the subject drifts out
    // of focus as it closes on the camera; `postfx.render` re-derives the circle
    // of confusion from `settings.dof.focus` on every frame, so this is enough.
    if (this.postfx.settings.dof.enabled && !this._staticCam && this.rig.focusDistance > 0.1) {
      this.postfx.settings.dof.focus = this.rig.focusDistance;
    }

    // Point sprites are sized in metres, so they must track the live FOV.
    this.particles.setViewport(this.renderer.domElement.height / this.renderer.getPixelRatio(), this.camera.fov);
    // `project()` below and the shadow cascade fit both read matrixWorldInverse.
    // three only refreshes that during render, so without this the sun flare and
    // the cascades are a frame behind the camera they belong to.
    this.camera.updateMatrixWorld(true);

    this.lighting.update(dt, player.position);

    // --- camera motion --------------------------------------------------------
    // A hard cut (tv tower change, restage, rig.snap) teleports the camera. Both
    // the TAA history and the motion-blur velocity buffer describe the OLD view,
    // so carrying them across the cut ghosts one frame of the previous shot into
    // the new one. Detect the teleport from the camera's own displacement.
    const camMove = _camVel.subVectors(this.camera.position, this._prevCamPos).length();
    const cut = this._camCut || camMove > Math.max(6, player.speed * dt * 6);
    this._prevCamPos.copy(this.camera.position);
    this._camCut = false;
    if (cut) {
      this.postfx.resetHistory();
      _camVel.set(0, 0, 0);
    } else {
      _camVel.divideScalar(Math.max(dt, 1e-4));
    }

    // Fog + sun-flare follow the sky.
    const sunUp = clamp(this.sky.sunDirection.y, 0, 1);
    this.scene.fog.color.copy(this.sky.skyColour()).multiplyScalar(1.15);
    this.scene.fog.density = 0.00030 + (1 - sunUp) * 0.00035 + this.weather.rain * 0.0020;

    const fwd = this.camera.getWorldDirection(_fwd);
    const sunWorld = _tmp.copy(this.sky.sunDirection).multiplyScalar(3000).add(this.camera.position);
    const ndc = sunWorld.project(this.camera);
    const inFront = ndc.z < 1 && Math.abs(ndc.x) < 1.4 && Math.abs(ndc.y) < 1.4;
    const facing = this.sky.sunDirection.dot(fwd);
    this.postfx.setSunScreen(ndc.x * 0.5 + 0.5, ndc.y * 0.5 + 0.5,
      inFront && facing > 0.1 ? clamp(facing, 0, 1) * clamp(sunUp * 3, 0, 1) : 0);

    // MOTION BLUR FOLLOWS THE CAMERA, NOT THE CAR.
    //
    // The radial term in `postfx`'s motion pass smears the WHOLE frame away
    // from a vanishing point; it is there to sell the speed of a camera that is
    // itself travelling. Driving it off `player.speed` meant a static trackside
    // tower or an elevated establishing shot got full-strength smear applied to
    // the barriers, the grandstands and the skyline while the camera sat still —
    // `tv` and `wide` came out looking like a photograph of a photograph. The
    // cars' own streaks come from the velocity buffer and need no help.
    //
    // So: measure the camera's forward ground speed and use that. Chase and
    // cockpit still get the full effect (the camera really is doing 300 km/h),
    // tv/hero/wide get essentially none, and the vanishing point is put where
    // the camera is actually going instead of assuming the middle of the frame.
    const along = Math.max(0, _camVel.dot(fwd));
    // SHUTTER ANGLE BELONGS TO THE LENS, NOT TO THE CAR.
    //
    // Killing the radial term for the world-feed cameras was only half the fix.
    // The velocity buffer still blurs whatever moves across the frame, and a long
    // lens panning with a car at 100 m/s moves the ENTIRE background across the
    // frame — so at a 0.42 shutter and a 14 px ceiling the `tv` and `wide` frames
    // came out uniformly smeared, barriers, fence, skyline and cars alike. A real
    // world-feed camera runs about 1/500 s: the pan is crisp and only the wheels
    // and the sparks streak. Onboard footage is the opposite — a long shutter is
    // most of what sells the speed.
    const onboard = ONBOARD_MODES.has(this.rig.mode);
    this.postfx.setShutter(onboard ? 0.42 : 0.11, onboard ? 13 : 5);
    this.postfx.setMotionBlur(clamp(along / 105, 0, 1) * (this.rig.mode === 'cockpit' ? 1.15 : 0.85));
    if (along > 2) {
      const vp = _tmp.copy(this.camera.position).addScaledVector(_camVel, 400 / along).project(this.camera);
      this.postfx.setBlurCenter(clamp(vp.x, -1.6, 1.6) * 0.5 + 0.5, clamp(vp.y, -1.6, 1.6) * 0.5 + 0.5);
    } else {
      this.postfx.setBlurCenter(0.5, 0.5);
    }

    // HUD.
    if (this.hud.visible) {
      this.hud.render({
        telemetry: player.telemetry,
        race: this.session.snapshot(0),
        cars: this.session.carDots(),
        playerIndex: 0,
        banner: null,
        flag: this.session.flag,
      });
    }

    this.audio.update(dt);
  }

  render(dt) {
    const t0 = performance.now();
    this.renderer.info.reset();
    this.postfx.render(dt);
    this.stats.drawCalls = this.renderer.info.render.calls;
    this.stats.triangles = this.renderer.info.render.triangles;
    this.stats.renderMs = performance.now() - t0;
  }

  // -- main loop -----------------------------------------------------------

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      this._raf = requestAnimationFrame(loop);
      // rAF hands us a `now` on the frame clock, but `lastTime` was seeded from
      // performance.now() at start(); on the first frame after a resume the two
      // can disagree by a whole frame and produce a NEGATIVE dt — which then
      // averaged out to a negative `stats.fps`, the number the debug HUD and
      // every perf probe read. Clamp to a sane frame window.
      let dt = (now - this.lastTime) / 1000;
      this.lastTime = now;
      if (!(dt > 0)) dt = FIXED_DT;
      if (dt > 0.25) dt = 0.25;

      this._fpsSamples.push(dt);
      if (this._fpsSamples.length > 60) this._fpsSamples.shift();
      this.stats.fps = 1 / (this._fpsSamples.reduce((a, b) => a + b, 0) / this._fpsSamples.length);

      this.accumulator += dt;
      let steps = 0;
      while (this.accumulator >= FIXED_DT && steps < 5) {
        if (!this.frozen) this.step(FIXED_DT);
        this.accumulator -= FIXED_DT;
        steps++;
      }
      this.updateVisuals(dt);
      this.render(dt);
      this.frame++;
    };
    this._raf = requestAnimationFrame(loop);
  }

  pause() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  // -- capture contract ----------------------------------------------------

  _installCaptureAPI() {
    const api = {
      ready: false,
      version: 'apex-gp-1',
      engine: this,
      pause: () => this.pause(),
      resume: () => this.start(),
      renderFrame: (i) => this.renderFrame(i),
      capture: (shot, i) => this.capture(shot, i),
      settle: () => this.settle(),
      stats: () => this.stats,
    };
    window.__APEX__ = api;
  }

  /** Advance the sim by exactly one fixed step and render one frame. */
  renderFrame(i) {
    if (!this.frozen) this.step(FIXED_DT);
    // `updateVisuals` applies `_staticCam` itself (see the note there), so the
    // whole camera-derived chain agrees with the camera we are about to render.
    this.updateVisuals(FIXED_DT);
    this.render(FIXED_DT);
    this.frame++;
    void i;
  }

  /** Await pending PMREM work and force shader compilation. */
  async settle() {
    this.lighting.refreshEnvironment();
    try {
      await this.renderer.compileAsync(this.scene, this.camera);
    } catch {
      this.renderer.compile(this.scene, this.camera);
    }
    // Two throwaway frames flush the post stack's own programs.
    this.postfx.render(FIXED_DT);
    this.postfx.render(FIXED_DT);
    await new Promise((r) => setTimeout(r, 0));
  }

  /**
   * Deterministically pose the world for a named shot.
   * Every shot resets the RNG-independent state it needs, so repeated captures
   * of the same name produce identical frames.
   */
  async capture(shot, frameIndex = 0) {
    this.pause();
    // A capture must never include the boot overlay (its fade needs wall time).
    document.getElementById('apex-loading')?.remove();
    this.captureShot = shot;
    this.captureAutoDrive = true;
    this.frozen = false;
    this.frame = 0;
    this.simTime = 0;
    this._staticCam = null;
    // A capture restages the field and teleports the camera: drop the temporal
    // history and every live particle, or the first frames of one shot carry the
    // tail of the previous one.
    this._camCut = true;
    this.postfx.resetHistory();
    this.particles.reset();

    const c = this.circuit;
    const P = this.player.vehicle;

    /** Speed the AI would actually be doing here — keeps the field stable. */
    const paceAt = (s) => this.field.profile[c.sampleIndex(s)] * 0.97;

    /**
     * Stage the whole field around the player: a few cars ahead (so the frame
     * has depth) and the rest strung out behind, all at racing pace.
     */
    const put = (s, lateral, speed) => {
      const AHEAD = [17, 33, 54];
      // KEEP THE FIELD ON THE ROAD. A fixed +-1.6 m offset from the racing line
      // puts a car on the kerb wherever the line runs near the edge (the line
      // reaches +-5 m on a 7.6 m half-width), which is exactly where every
      // capture stages them. Parked on a kerb, the FX layer sees `kerbBand` for
      // twenty cars at once and turns the corner into a firework display, and
      // the physics is fighting for grip it does not have. Offset TOWARD the
      // centre of the road and clamp well inside the white line.
      const lane = (at, side) => {
        const line = c.racingLineOffset(at);
        const room = Math.max(0, c.halfWidth - 1.5);
        const off = side * 1.7 * (Math.abs(line) > room * 0.55 ? -Math.sign(line) * side : 1);
        return clamp(line + off, -room, room);
      };
      this.field.cars.forEach((car, i) => {
        let off;
        if (i === 0) off = 0;
        else if (i <= AHEAD.length) off = AHEAD[i - 1];
        // ~19 m at racing pace is ~0.22 s — a close but readable timing tower.
        else off = -(14 + (i - AHEAD.length) * 19);
        const at = c.wrapS(s + off);
        const lat = i === 0 ? lateral : lane(at, (i % 2) ? 1 : -1);
        car.vehicle.reset({ s: at, lateral: lat, speed: i === 0 ? (speed ?? paceAt(at)) : paceAt(at) });
      });
      void P;
    };

    /**
     * Stage a moving shot upstream of `s` so that after the harness's ~90 warm
     * frames (1.5 s) the car is actually AT the point we chose.
     */
    const lead = (s) => c.wrapS(s - paceAt(s) * 1.45);

    /** A photogenic medium-fast corner: big enough radius to be taken at speed. */
    const findCorner = () => {
      let best = 0, bestSpeed = 0;
      for (let i = 0; i < c.samples.length; i += 2) {
        const k = Math.abs(c.samples[i].curvature);
        if (k < 1 / 240 || k > 1 / 95) continue;
        const v = this.field.profile[i];
        if (v > bestSpeed) { bestSpeed = v; best = i; }
      }
      return best * c.step;
    };

    // Default look: mid-afternoon, dry, HUD off.
    this.sky.setTimeOfDay(15.2);
    this.weather.setState(this._weatherFlag ?? 'dry', { immediate: true });
    this.hud.setVisible(false);
    this.postfx.settings.dof.enabled = false;
    this.postfx.settings.bloom.strength = 0.42;
    this.postfx.settings.vignette = 0.32;
    this.postfx.settings.flare = 0.32;
    this.rig.orbitSpeed = 0;

    // A corner with elevation and a good background, plus a long straight.
    const CORNER_S = c.wrapS(findCorner());
    const STRAIGHT_S = c.wrapS((c.drsZones[0]?.startS ?? 0) + 180);
    const HERO_S = c.wrapS(findCorner() + 260);

    switch (shot) {
      case 'cockpit':
        put(lead(CORNER_S), c.racingLineOffset(lead(CORNER_S)));
        this.rig.setMode('cockpit');
        break;

      case 'tv':
        put(lead(c.wrapS(CORNER_S - 20)), c.racingLineOffset(lead(c.wrapS(CORNER_S - 20))));
        this.rig.setMode('tv');
        // See the note in `updateVisuals`: a world feed is a long lens wide open,
        // and the shallow depth of field is what turns the foreground catch fence
        // from a hard black lattice into the grey veil a photograph shows.
        this.postfx.settings.dof.enabled = true;
        this.postfx.settings.dof.aperture = 0.0009;
        this.postfx.settings.dof.maxblur = 0.007;
        break;

      case 'beauty': {
        this.sky.setTimeOfDay(17.6);
        put(HERO_S, 0, 0);
        this.frozen = true;
        this.rig.setMode('hero');
        this.rig.orbitAngle = 0.72;   // three-quarter front, from the car's right
        this.postfx.settings.dof.enabled = true;
        this.postfx.settings.dof.focus = 8.8;
        this.postfx.settings.dof.aperture = 0.0011;
        this.postfx.settings.dof.maxblur = 0.008;
        this.postfx.settings.bloom.strength = 0.55;
        this.postfx.settings.flare = 0.5;
        break;
      }

      case 'wide':
        put(lead(CORNER_S), c.racingLineOffset(lead(CORNER_S)));
        this.rig.setMode('wide');
        break;

      case 'grid': {
        this.sky.setTimeOfDay(10.4);   // side light so the liveries read
        this.field.cars.forEach((car, i) => {
          const slot = c.gridSlot(i);
          car.vehicle.reset({ s: slot.s, lateral: slot.lateral, speed: 0 });
        });
        this.frozen = true;
        const g0 = c.gridSlot(0);
        // Behind the last row, elevated: the classic pre-start establishing shot.
        const eye = c.pointAt(c.wrapS(g0.s - 108), 0, 0);
        eye.y += 9.5;
        const look = c.pointAt(c.wrapS(g0.s + 6), 0, 0);
        look.y += 1.0;
        this._staticCam = { position: eye, lookAt: look, fov: 34 };
        break;
      }

      case 'wheel': {
        put(HERO_S, 0, 0);
        this.frozen = true;
        const car = this.player.model;
        const hub = new THREE.Vector3(0.81, 0.36, -1.62).applyQuaternion(P.quaternion).add(P.position);
        const eye = hub.clone().add(new THREE.Vector3(1.55, 0.42, -1.15).applyQuaternion(P.quaternion));
        this._staticCam = { position: eye, lookAt: hub, fov: 34 };
        this.postfx.settings.dof.enabled = true;
        this.postfx.settings.dof.focus = eye.distanceTo(hub);
        this.postfx.settings.dof.aperture = 0.0038;
        this.postfx.settings.dof.maxblur = 0.010;
        void car;
        break;
      }

      case 'front': {
        this.sky.setTimeOfDay(16.8);
        put(HERO_S, 0, 0);
        this.frozen = true;
        const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(P.quaternion);
        // Ahead of the nose, looking back down the centreline.
        const eye = P.position.clone().addScaledVector(fwd, 9.2);
        eye.y += 0.58;
        const look = P.position.clone().addScaledVector(fwd, -0.4);
        look.y += 0.40;
        this._staticCam = { position: eye, lookAt: look, fov: 30 };
        this.postfx.settings.dof.enabled = true;
        this.postfx.settings.dof.focus = 9.2;
        this.postfx.settings.dof.aperture = 0.0022;
        break;
      }

      case 'hud':
        put(lead(STRAIGHT_S), c.racingLineOffset(lead(STRAIGHT_S)));
        this.rig.setMode('chase');
        this.hud.setVisible(true);
        break;

      case 'chase':
      default:
        put(lead(CORNER_S), c.racingLineOffset(lead(CORNER_S)));
        this.rig.setMode('chase');
        break;
    }

    this.postfx.applySettings();
    this.lighting.syncToSky();
    this.lighting.refreshEnvironment();

    this.field.syncModels();
    this.rig.target.speed = P.speed;
    this._applyShotCamera(frameIndex);
    this.rig.snap();
    this.rig.update(FIXED_DT);
    // The rig knows its own subject distance; a rig-driven DOF shot should focus
    // there rather than on a hard-coded number that drifts when the camera moves.
    if (!this._staticCam && this.postfx.settings.dof.enabled && this.rig.focusDistance > 0.1) {
      this.postfx.settings.dof.focus = this.rig.focusDistance;
      this.postfx.applySettings();
    }
    this.field.syncModels();
    await this.settle();
    return true;
  }

  _applyShotCamera(_frameIndex = 0) {
    if (!this._staticCam) return;
    const { position, lookAt, fov } = this._staticCam;
    this.camera.position.copy(position);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(lookAt);
    if (this.camera.fov !== fov) { this.camera.fov = fov; this.camera.updateProjectionMatrix(); }
    this.rig.position.copy(position);
    this.rig.lookAt.copy(lookAt);
  }

  dispose() {
    this.pause();
    window.removeEventListener('resize', this._onResize);
    this.input.dispose();
    this.hud.dispose();
    this.particles.dispose();
    this.audio.dispose();
    this.weather.dispose();
    this.field.dispose();
    this.postfx.dispose();
    this.lighting.dispose();
    assets.dispose();
    this.renderer.dispose();
  }
}
