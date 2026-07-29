# APEX GP — Engine Contract

This is the binding interface document for the APEX GP renderer. Fifteen
specialists work on this tree in parallel. **Anything documented here is a
promise other modules rely on.** Change a signature and you break someone else;
add to it freely.

---

## 0. Conventions

### Units and axes
| Thing | Convention |
|---|---|
| Length | **metres** |
| Angle | **radians** (degrees only in a few named `...Deg` parameters) |
| Time | **seconds** |
| Mass | kg, force N, torque Nm |
| Speed in UI | m/s internally, km/h only at the HUD boundary |
| Up | **+Y** |
| Handedness | right-handed (three.js default) |

### Car-local frame (identical for every car)
```
-Z = forward        +X = the car's right        +Y = up
origin = ground plane directly under the centre of gravity
front axle  z = -1.62      rear axle z = +1.98      wheelbase 3.60
nose tip    z = -3.00      tail      z = +2.45      overall width 2.00
```
Yaw ψ is a rotation about +Y. Forward = `(-sin ψ, 0, -cos ψ)`, right =
`(cos ψ, 0, -sin ψ)`. **Positive yaw rate = turning LEFT. Positive steer =
turning RIGHT.**

### Track frame
For any circuit sample:
```
tangent = direction of travel
right   = tangent x up      (the driver's right hand)
s       = arc length in metres from the start/finish line, wraps at circuit.length
lateral = signed metres along `right` from the centreline
curvature k = dT/ds . right     (POSITIVE = the track turns right)
```

### Wheel order
`[frontLeft, frontRight, rearLeft, rearRight]` — everywhere, without exception.

### Render order / layers
| renderOrder | contents |
|---|---|
| `-1000` | `Sky` mesh (depthTest **off**, depthWrite off, drawn first) |
| `0` | all opaque world geometry |
| `20` | particle systems (`fx/particles.js`) |
| `30` | rain (`weather/weather.js`) |
| DOM `z-index: 10` | HUD canvas overlay |

Transparent surfaces use `depthWrite: false`. Coplanar decals (track lines,
grid boxes, start line) use `polygonOffset` with **negative** factor/units;
surfaces that must sit *behind* (run-off apron, pit lane) use positive.

### Determinism
`Math.random` is banned outside `src/core/rng.js`. Everything seeds from
`MASTER_SEED`. Use `makeRng(seed)` or `rngFor('some/name')`.

---

## 1. Module map

```
src/
  main.js                 boot + loading overlay + debug HUD
  core/
    engine.js             renderer, scene, fixed-step loop, window.__APEX__
    input.js              keyboard + gamepad -> normalised control state
    assets.js             procedural asset registry + loft/superellipse/merge helpers
    rng.js                seeded PRNG, value/ridged/worley noise, clamp/lerp/smoothstep
  textures/
    procedural.js         THE shared texture library (see §4)
  render/
    sky.js                Preetham sky + clouds, infinite skybox
    lighting.js           sun, hemisphere fill, PMREM IBL from the sky, shadow cascade
    postfx.js             GTAO -> DOF -> CA/motion blur -> bloom -> ACES -> LUT/flare/grain -> SMAA
  track/
    circuit.js            centreline, road/kerb/line meshes, THE sampling API (see §3)
    environment.js        terrain, run-off, barriers, fence, stands+crowd, pits, gantries, trees
  car/
    chassis.js            body geometry + CarModel assembly
    materials.js          per-team material bundle
    livery.js             TEAMS, grid, livery texture painting, decal helper
    wheels.js             tyres, rims, brakes, double-wishbone linkage
  physics/
    vehicle.js            3-DOF rigid body, Pacejka tyres, aero, gearbox, ERS
  ai/
    opponents.js          speed profile, pure-pursuit AI, OpponentField
  camera/
    cameras.js            CameraRig: chase/cockpit/halo/tv/hero/wide
  hud/
    hud.js                Canvas2D broadcast HUD + lap-time formatters
  fx/
    particles.js          smoke / dust / sparks / spray / debris pools
  audio/
    engine.js             WebAudio V6 turbo-hybrid synthesis
  weather/
    weather.js            weather states, wet grip, drying line, rain
  game/
    race.js               grid, lap/sector timing, standings, flags, DRS enablement
```

Dependency direction (no cycles): `rng -> textures -> assets -> {render, track,
car, fx} -> {physics, ai, camera, hud, weather, game} -> core/engine -> main`.
`car/chassis.js` imports UV constants from `car/livery.js`, never the reverse.

---

## 2. The capture contract

`src/core/engine.js` installs:

```js
window.__APEX__ = {
  ready: false,                    // true only after sky, IBL, world and cars exist
  version: 'apex-gp-1',
  engine,                          // the live Engine instance (debugging)
  pause(),                         // stop rAF; frames become manual
  resume(),
  capture(shotName, frameIndex),   // async; poses camera + sim deterministically
  renderFrame(i),                  // advance the sim by exactly 1/60 and render one frame
  settle(),                        // async; awaits PMREM + shader compilation
  stats(),                         // { fps, drawCalls, triangles, simMs, renderMs }
};
```

`capture()` supports these shot names. Each one restages the **entire field**,
sets time of day, weather, HUD visibility and the post-processing look, then
snaps the camera:

| shot | pose |
|---|---|
| `chase` | spring chase camera, mid-corner, at racing pace |
| `cockpit` | driver eye point behind the halo hoop |
| `tv` | nearest trackside broadcast tower, long lens |
| `beauty` | stationary hero orbit, golden hour, DOF |
| `wide` | elevated establishing shot of a circuit section |
| `grid` | full 20-car starting grid from behind, morning light |
| `wheel` | tight front wheel / suspension / brake detail, DOF |
| `front` | head-on, front-wing detail, DOF |
| `hud` | chase view down a DRS straight with the full HUD |

Moving shots are staged **upstream** of the target point by `pace * 1.45 s` so
the car arrives there after the harness's ~90 warm-up frames. Static shots set
`engine.frozen = true` so `renderFrame` renders without stepping physics.

**Debug query flags** (`?flag=value`, engine reads them once at boot):
`fx=0` bypass the whole post stack, `ao|dof|bloom|smaa|look|preGrade=0|1`,
`env=<float>` IBL intensity, `exposure=<float>`, `fog=0`.

---

## 3. Circuit sampling API — `track/circuit.js`

The single source of truth for where the road is. Physics, AI, cameras, HUD,
weather and environment placement all go through it.

```js
const circuit = new Circuit({ width = 13.4 });
circuit.build();                  // -> THREE.Group (the engine adds it to the scene)

circuit.length                    // centreline length, metres
circuit.step                      // metres between stored samples (~2.0)
circuit.halfWidth                 // half the racing surface width
circuit.samples                   // Sample[] — read-only, indexed by s / step
circuit.sectorStarts              // [0, L/3, 2L/3]
circuit.drsZones                  // [{ detectS, startS, endS, length }]

circuit.wrapS(s)                  // -> s in [0, length)
circuit.sampleIndex(s)            // -> index into samples[]
circuit.sampleAt(s, out?)         // -> interpolated Sample (allocates unless `out` given)
circuit.frameAt(s)                // alias of sampleAt
circuit.pointAt(s, lateral, lift, out?)   // -> THREE.Vector3 world position on the surface
circuit.curvatureAt(s)            // -> 1/m, +ve = right
circuit.racingLineOffset(s)       // -> lateral metres of the ideal line
circuit.racingLinePoint(s, lift?) // -> THREE.Vector3
circuit.nearest(vec3, hintS?)     // -> { s, lateral, height, surfaceY, sample }
circuit.onTrack(lateral)          // -> boolean
circuit.sectorOf(s)               // -> 0 | 1 | 2
circuit.drsZoneAt(s)              // -> zone | null
circuit.gridSlot(i)               // -> { s, lateral, position, heading, tangent }
circuit.surfaceHeightAt(x, z)     // -> y
```

`Sample = { s, position, tangent, right, up, curvature, banking, racing, width }`
(all `THREE.Vector3` fields are live references into `samples[]` — **do not
mutate them**; `sampleAt` returns a fresh/interpolated object you may mutate).

Always pass `hintS` to `nearest()` when you have a previous value — it turns an
O(cells) search into an O(1) local scan.

---

## 4. Procedural texture API — `textures/procedural.js`

### MaterialMaps
Surface generators return:
```js
{
  map,          // albedo, SRGBColorSpace
  normalMap,    // tangent-space normal, NoColorSpace, OpenGL +Y
  ormMap,       // R = AO, G = roughness, B = metalness (glTF ORM packing)
  aoMap, roughnessMap, metalnessMap,   // all === ormMap (one sampler, three slots)
  normalScale,  // THREE.Vector2
  size,         // pixels per side
  worldSize,    // metres covered at repeat = 1
}
```
Usage:
```js
import { asphalt, mapsToMaterial, cloneMaps, setRepeat, repeatForMetres } from '../textures/procedural.js';
const maps = asphalt({ wear: 0.5 });
const mat = new THREE.MeshStandardMaterial({ ...mapsToMaterial(maps), vertexColors: true });
```

**TILING RULE (important).** Generators are memoised, so two callers get the
*same* `THREE.Texture` objects and therefore share `texture.repeat`. If you need
your own tiling, call `cloneMaps(maps)` first (cheap — the clone reuses the same
GPU upload) or pass a unique `key` option to the generator.

### Surface generators
| function | worldSize | notes |
|---|---|---|
| `asphalt({size, wear, coarse, key})` | 4 m | aggregate, patches, thin tar seams |
| `carbonFibre({size, tows, tint, key})` | 0.25 m | 2×2 twill, filament streaks |
| `rubber({size, scuff, key})` | 0.5 m | matte granular carcass |
| `brushedMetal({size, roughBase, anisotropy, key})` | 0.3 m | metalness 1 |
| `concrete({size, stain, key})` | 2 m | pits, streak grime |
| `grass({size, dry, key})` | 3 m | blades + clumps |
| `gravel({size, key})` | 1.5 m | run-off trap |
| `paintedLine({size, colour, wear, key})` | 2 m | worn white paint |
| `kerbStripe({size, a, c, blocks, ribs, key})` | 4 m | U runs ALONG the kerb |
| `fabric({size, colour, key})` | 1 m | team kit / banners |

`SURFACES` is a name → generator map for the registry.

### Sprites, atlases and single textures
```js
crowdSprite({cell})            // 8x4 spectator atlas (CROWD_COLS/CROWD_ROWS exported)
crowdSpriteUV(i)               // -> { offset, scale }
decalAtlas({cell})             // 4x4 sponsor/marking atlas; DECAL_NAMES exported
decalAtlasUV(name)             // -> { offset, scale }
tyreProfileMap({compound, size, repeats})  // u = circumference, v = across the profile
                               // v: 0 inner bead, 0.5 tread crown, 1 outer bead
COMPOUND_COLOURS               // { soft, medium, hard, inter, wet }
smokeSprite({size, wisp})      // soft alpha blob
sparkSprite({size})            // hot streak
flareSprite({size, ring})      // lens-flare element
foliageSprite({size, hue})     // alpha-tested tree card
gradientStrip(stops, {width})  // 1-D ramp for HUD bars
noiseTile({size})              // NoColorSpace, NearestFilter, no mips
setTextureAnisotropy(n)        // called once by the engine
disposeAll()                   // teardown only
```

---

## 5. Module APIs

### `core/assets.js`
```js
assets.attachRenderer(renderer)
assets.get(key, factory)        // memoised; also .geometry() .material() .texture()
assets.slowest(n)               // bake-time budget report
assets.stats() / assets.dispose()

loft(sections, { closed, caps })       // sections: Vector3[][] with equal point counts
superellipse(count, hw, hh, n, opts)   // closed cross-section ring
mergeGeometries(list)                  // position/normal/uv/index merge
setShadows(root, cast, receive)
```
`loft` winding: **(ring tangent) × (row direction) points OUT of the surface.**
Ribbon builders in `circuit.js` / `environment.js` follow the same rule —
`right × tangent = +up`, so a ground ribbon indexes `(a, b, d), (b, e, d)`.

### `core/input.js`
```js
const input = new Input(window, { steerRate, pedalRate, deadzone });
input.update(dt) -> state   // { steer -1..1, throttle 0..1, brake, clutch, drs, ers, lookBack, gamepad }
input.actions               // edge-triggered: shiftUp, shiftDown, camera, reset, pause
input.on(name, cb) / input.endFrame() / input.isDown(action)
input.setVirtual(partial|null)   // force the state (capture, replay, AI-driven player)
```

### `render/sky.js`
```js
const sky = new Sky({ timeOfDay, turbidity, cloudCoverage, cloudDensity, intensity });
sky.mesh                     // add to the scene; renderOrder -1000, depthTest off
sky.sunDirection             // unit Vector3, origin -> sun (READ ONLY)
sky.setTimeOfDay(hours)      // 0..24, retunes turbidity/mie for golden hour
sky.setSun(elevationDeg, azimuthDeg)
sky.setClouds({ coverage, density, scale, height })
sky.sunColour(target?) / sky.sunIntensity() / sky.skyColour(target?)
sky.update(dt)               // drifts the cloud layer
```
Radiance is scaled by `uIntensity` (0.30) and clamped to `uMaxRadiance` (30).
The sun disc is deliberately **not** physically bright — the direct sun is a real
`DirectionalLight`; the disc only needs to bloom.

### `render/lighting.js`
```js
const lighting = new Lighting(renderer, scene, sky, { shadowMapSize, shadowRadius, environmentIntensity });
lighting.sun                  // DirectionalLight, castShadow
lighting.fill                 // HemisphereLight
lighting.refreshEnvironment() // re-run PMREM from the sky (call after a sky change)
lighting.syncToSky()          // pull sun colour/intensity from the sky
lighting.setCascade(radius, distance)
lighting.setShadowFocus(vec3)
lighting.update(dt, focus)    // texel-snapped cascade follow + periodic IBL refresh
lighting.setEnvironmentIntensity(v)
```

### `render/postfx.js`
```js
const fx = new PostFX(renderer, scene, camera, { msaa });
fx.settings = { bloom{enabled,strength,radius,threshold}, ao{...}, dof{...},
                motionBlur{...}, aberration, vignette, grain, flare, lutMix,
                saturation, exposureTrim, smaa };
fx.applySettings() / fx.enable(name, on) / fx.render(dt) / fx.setSize(w, h) / fx.setCamera(cam)
fx.setMotionBlur(t01) / fx.setBlurCenter(u, v) / fx.setSunScreen(u, v, visibility)
fx.setLUT(data3DTexture)
makeLookLUT(size, { contrast, pivot, shadowTint, highlightTint, saturation, lift })
```
`bloom.threshold` is in **linear scene-referred** units. Sky radiance sits around
1–1.5 and the sun disc at 30; anything below ~2 makes the sky bloom and washes
the frame out. Pass ordering (linear before `OutputPass`, display after) is load
bearing.

### `car/livery.js`
```js
TEAMS                 // 10 teams x 2 drivers
teamById(id) / fullGrid() -> [{ team, driver, number, index, seat }]
buildLiveryTexture(team, driver) -> CanvasTexture   // memoised, flipY = false
makeDecalPlane(name, w, h, material) -> Mesh
BODY_Z0 / BODY_Z1 / bodyU(z) / BODY_V
```
**BODY-UV SPACE** (shared with `chassis.js` and `materials.js`):
`u` = longitudinal, 0 at the nose tip → 1 at the tail (`bodyU(z)`);
`v` = circumferential, `0.00` right flank → `0.25` top → `0.50` left flank →
`0.75` floor → `1.00` right again. The livery canvas is 2048×1024 and
`flipY = false`, so canvas Y maps straight to v.
A new team is just a new `TEAMS` entry; override `team.paint(ctx, W, H, team, driver)`
for a bespoke painter.

### `car/chassis.js`
```js
buildChassisGeometry() -> { buckets: Map<materialName, BufferGeometry>, drsFlap }
createCarModel(entry, { liveryTexture, detail }) -> CarModel
model.group / model.materials / model.wheels / model.anchors
model.setDRS(0..1) / setSteer(rad) / setWheelSpin([4]) / setSuspension([4]) / setBrakeHeat(t)
AXLE_FRONT_Z, AXLE_REAR_Z, WHEELBASE, TRACK_FRONT, TRACK_REAR, CAR_LENGTH, CAR_WIDTH
```
Body pieces are **merged per material** (~8 meshes) and the geometry is cached
and shared by all 20 cars; only materials differ. Anything that animates must be
a separate child (see `drsPivot`).
`anchors = { cockpitEye, chaseTarget, nose, tail, exhaust, roll, frontWing }`.

### `car/materials.js`
`createCarMaterials(team, liveryMap)` → `{ carbon, carbonMatte, paint,
paintSecondary, accent, metal, darkMetal, titanium, exhaust, tyre, glass,
cockpitTrim, brakeDisc, brakeDuct, caliper, rainLight, decal, setBrakeHeat(t),
setRainLight(on), setWetness(w), dispose() }`.
Material-bucket names in `buildChassisGeometry()` must exist on this object.

### `car/wheels.js`
```js
buildWheelSet(materials, { frontZ, rearZ, frontTrack, rearTrack, chassis, detail }) -> WheelSet
set.setSteer(rad)                  // front only, Ackermann applied
set.setSpin([fl, fr, rl, rr])      // absolute wheel angle
set.setSuspension([fl, fr, rl, rr])// metres, +ve = compressed
set.setCompound('soft'|'medium'|'hard'|'inter'|'wet')
set.setBrakeGlow([4])
set.wheels[i] = { travelPivot, steerPivot, spinGroup, front, side, links, linkMeshes }
TYRE_RADIUS, TYRE_HALF_WIDTH_FRONT, TYRE_HALF_WIDTH_REAR, RIM_RADIUS
```

### `physics/vehicle.js`
```js
const v = new Vehicle({ circuit, config, id });
v.reset({ s, lateral, speed })
v.setControls({ steer, throttle, brake, drs, ers, shiftUp, shiftDown, autoGearbox })
v.step(dt)                    // FIXED dt only
v.pose = { position, quaternion }
v.telemetry = { speed, speedKph, rpm, rpmNorm, gear, throttle, brake, drs, ers,
                gLat, gLong, wheelSpin[], suspension[], slipRatio[], slipAngle[],
                tyreTemp[], tyreLoad[], brakeTemp[], lockup[], onTrack,
                trackS, trackLateral }
v.corneringLimit(speed)       // peak lateral m/s^2 (used by the AI profile)
v.surfaceProbe = (worldPos) => ({ grip, drag })   // injected by the game
DEFAULT_CONFIG                // every tunable, documented inline
```

### `ai/opponents.js`
```js
buildSpeedProfile(circuit, vehicle, { brakeG, accelG, safety, topSpeed }) -> Float32Array
new AIDriver({ vehicle, circuit, profile, skill, seed, name }).update(dt, rivalVehicles)
new OpponentField({ circuit, scene, entries, playerIndex, detail })
field.cars[i] = { entry, vehicle, model, ai, index }
field.profile / field.player / field.update(dt) / field.syncModels() / field.dispose()
```
`field.update(dt)` steps AI + physics + de-penetration. `field.syncModels()` is
the only thing that touches the scene graph — call it once per RENDER frame.

### `camera/cameras.js`
```js
const rig = new CameraRig(camera, { circuit, topSpeed });
rig.follow({ position, quaternion, speed, telemetry })   // live references
rig.setMode('chase'|'cockpit'|'halo'|'tv'|'hero'|'wide') / rig.cycleMode()
rig.update(dt) / rig.snap() / rig.addShake(0..1)
rig.orbitSpeed   // set to 0 for a deterministic hero pose
CAMERA_MODES
```
Springs use **velocity feed-forward** (damping is relative to the target's own
velocity), otherwise a chase camera lags by `2v/ω` — ~35 m at racing speed.
Cockpit/halo are rigid (`stiffness = 1e6`); only the look direction lags.

### `hud/hud.js`
```js
const hud = new HUD(container, { circuit });
hud.resize(w, h, dpr) / hud.setVisible(bool) / hud.dispose()
hud.render({ telemetry, race, cars, playerIndex, banner, flag })
formatLapTime(seconds) / formatGap(seconds)
```
`cars` is `[{ index, s, lateral, colour }]` (see `RaceSession.carDots()`).

### `fx/particles.js`
```js
const fx = new Particles(scene, { maxSmoke, maxDust, maxSpark, maxSpray, maxDebris });
fx.emitSmoke(pos, vel, n, { colour }) / emitDust / emitSparks / emitSpray / emitDebris
fx.driveFromCar(car, dt, wetness)   // reads telemetry and emits the right effects
fx.update(dt) / fx.setWetness(w) / fx.setViewport(heightPx, fovDeg) / fx.dispose()
```
**Particle `size` is a world-space RADIUS IN METRES**, converted to pixels in the
vertex shader by `uPixelScale = viewportHeight / (2 tan(fov/2))`. Call
`setViewport` whenever the viewport or FOV changes.

### `audio/engine.js`
```js
const audio = new EngineAudio({ volume });
await audio.resume()          // must be called from a user gesture; safe to call anywhere
audio.attachPlayer(vehicle) / audio.update(dt) / audio.setMasterVolume(v)
audio.playShift(dir) / audio.playLockup(x) / audio.playKerb() / audio.dispose()
```
Nothing is constructed until `resume()` succeeds, which is what makes headless
capture silent and error-free.

### `weather/weather.js`
```js
const weather = new Weather({ sky, lighting, circuit, scene, carMaterials, trackMaterial });
weather.setState('dry'|'cloudy'|'damp'|'wet'|'storm', { immediate })
weather.update(dt, cars, focusPos)
weather.wetness / weather.rain / weather.label
weather.gripAt(s, lateral) -> 0..1     // feed into Vehicle.surfaceProbe
weather.dryness                        // Float32Array per circuit sample
weather.trackWetnessTexture            // DataTexture, u = s / circuit.length
WEATHER_STATES
```

### `game/race.js`
Race control (the session) **and** the game's front end. The constructor
signature is unchanged, so `core/engine.js` needs no edit; everything else is
additive. Optional constructor keys: `field, environment, weather, engine,
sessionType, format, difficulty, ui, seed`. Anything not passed is resolved
lazily from `window.__APEX__.engine` on the first `update()`.

```js
const session = new RaceSession({ circuit, cars, totalLaps, playerIndex });
session.start()                          // arm a grand prix + lights sequence
session.update(dt)                       // ONE FIXED STEP; call after field.update()
session.snapshot(index?)   // HUD-ready: lap, sector status, deltas, standings
session.carDots()          // minimap positions

// weekend
session.beginWeekend(format?, opts?)     // 'quick'|'grandPrix'|'sprint'|'timeTrial'
session.beginSession(type, opts?)        // 'practice'|'q1'|'q2'|'q3'|'race'|'timeTrial'
session.advanceWeekend() / session.nextSessionType
session.classify()                       // -> [{ position, code, timeText, points, ... }]
session.setDifficulty('rookie'|'amateur'|'pro'|'expert'|'legend')

// race control
session.setFlag(f) / session.localFlag(sector, kind, seconds)
session.deployVSC(s) / session.endVSC()
session.deploySafetyCar(laps) / session.endSafetyCar()
session.throwRedFlag(reason) / session.resumeFromRed()
session.requestPit(index?, { compound }) / session.cancelPit(index?)
session.addPenalty(index, seconds, reason) / session.retire(index, reason)
session.skipFormation() / session.seedReferenceTimes()

session.standings / .phase / .flag / .sectorFlags / .drsEnabled
session.classification / .fastestLap / .messages / .frontEnd
```
`phase` ∈ `formation | grid | countdown | green | running | red | finished |
classified`. `flag` ∈ `green | yellow | double | blue | red | sc | vsc |
chequered`.

**It writes to the sim**, in three documented places only: `_kinematic()` poses
a car along the circuit where the tyre model cannot help (formation lap, pit
lane, garage); SC/VSC/limiter clamp `vehicle.u/v` *after* `field.update()` has
stepped physics; and `cfg.mass` / `cfg.tyreWearRate` track fuel and compound
(`_deriveGeometry()` is re-run so the static corner loads stay consistent).
It also publishes `telemetry.{fuelKg, compound, tyreAge, tyreLife}` for the HUD,
drives `environment.setStartLights(n)` for the five-red-lights sequence, and
rewrites the `aCell` attribute of the `MarshalPosts` flag instances so local
yellow/blue/chequered flags actually fly.

Exports: `RaceSession` (default too), `RaceFrontEnd`, `POINTS`, `TYRES`,
`DRY_COMPOUNDS`, `DIFFICULTIES`, `SESSION_DEFS`, `WEEKEND_FORMATS`,
`PIT_SPEED_LIMIT`, `formatDelta`, `formatClock`, `formatSector`.

**Front end.** `RaceFrontEnd` mounts `#apex-frontend` (z-index 40) into `#app`
and owns the title, setup, pause, settings and results screens, styled to the
HUD's design language. It drives the engine only through documented API
(`engine.frozen`, `rig.setMode`, `hud.setVisible/setGlass`, `weather.setState`,
`audio.setMasterVolume`, `vehicle.setAssists`). **It removes itself the instant
`engine.captureShot` is set and never mounts under `navigator.webdriver`**, so
`tools/shot.mjs` output is untouched. Query flags: `?ui=0` force off,
`?ui=1` force on (which is how the shell itself can be screenshotted).

Race control likewise gets out of the way during a capture: it observes timing
and standings but never steers, and `seedReferenceTimes()` gives the staged
field a coherent set of lap/sector times derived from the AI speed profile so
the `hud` shot shows a real timing tower instead of dashes. The `grid` shot gets
five red lights on the gantry.

---

## 6. Performance budget (1080p, Apple M3 Max, target 60 fps)

| system | budget |
|---|---|
| draw calls | ≤ 450 (20 cars ≈ 260, environment ≈ 20, track 4) |
| triangles | ≤ 2.5 M |
| shadow pass | one 4096 cascade, ~55 m radius, texel-snapped |
| post stack | GTAO (12 samples) + bloom + SMAA; DOF only on hero shots |
| CPU sim | ≤ 2 ms for 20 cars at 1/60 |
| texture bakes | one-time, ~1 s total; check `assets.slowest()` |

Rules of thumb: instance anything repeated (barriers, crowd, trees, garages);
merge static geometry per material; never allocate `THREE.Vector3` inside a
per-frame loop (use the module-level scratch vectors each file already declares).
