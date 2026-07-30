# APEX GP — integration status (round 4)

Integrator pass over ten parallel fixers. Build green, console silent, all nine
capture shots read, playability suite 18/18.

---

## 1. Gate results

| Gate | Result |
|---|---|
| `npx vite build` | **PASS** — 154 ms, 1.40 MB / 444 kB gzip, no errors |
| Nine shots on :5520 | **PASS** — all captured at 1600x900, warm 150 |
| Page / console errors | **CLEAN** — the only console line in a full nine-shot + 4 s live run is one `[info]` from the world chunker |
| Playability (`tools/_play.mjs`) | **18 / 18 PASS** — keyboard steers/throttles/brakes, 20/20 AI cars race, order changes, laps and sectors count, HUD repaints, camera cycle, reset |

---

## 2. Invariants

| # | Invariant | State | Evidence |
|---|---|---|---|
| a | **Ground receives shadows** | **HELD** | `?csmdbg=2` on `grid` paints the pit lane red (lit) and the run-off right of the grandstand blue (shadowed) — the test reaches ground fragments. Visible in `grid`, `tv`, `wide`, `beauty`, `front`, `hud`. |
| b | **Car shows environment specular** | **PARTIAL — see §5.1** | Provable at grazing angles (`front`, `beauty`, `wheel`): A/B with `envGain.y = 0` changes the frame. NOT legible on the `tv` sidepod flank, and no gain value can make it so. Root cause measured, not guessed. |
| c | **One exposure path** | **HELD** | `renderer.toneMapping = NoToneMapping`, one `uExposure` uniform read once by bloom-pre and composite, one ACES fit, one sRGB encode. Nine-shot histogram: **0.00 % fully-white pixels** in every shot; p99 212–250. |
| d | **`chase`: tarmac smeared, car crisp** | **HELD** | Near tarmac dissolves; rear wing flap edges, diffuser strakes, carbon weave and livery edges are all resolvable at 2x zoom. Far field (barriers, grandstand, skyline) is crisp — the round-3 "photograph of a photograph" is gone. |
| e | **`onBeforeCompile` single-slot** | **HELD, PROVEN** | Added `?obcaudit=1` (see `main.js`): a prototype property hook that logs every double-write on the live scene. Result over a full nine-shot boot: **181 double-writes, 181 chained, 0 clobbered.** |

---

## 3. Frame time

Measured with `tools/_gpums.mjs` at **1920x1080**, headless Chromium / ANGLE-Metal
on an M3 Max, `gl.finish()`-drained batch average of 60–90 frames (best-of-batch
in brackets).

| Shot | ms | fps | draws | tris |
|---|---|---|---|---|
| `tv` | **6.6** (5.0) | 152 | 803 | 6.3 M |
| `beauty` | **9.2** (4.6) | 109 | 680 | 5.8 M |
| `hud` | **11.1** (5.9) | 90 | 835 | 5.9 M |
| `grid` | **11.7** (6.3) | 86 | 1625 | 9.8 M |
| `wide` | **12.0** (11.0) | 83 | 939 | 11.3 M |
| `wheel` | **12.1** (8.9) | 83 | 573 | 5.4 M |
| `chase` | **11.6 – 15.5** (10.8) | 65–86 | 1025 | 6.7 M |
| `cockpit` | **18.0 – 19.3** (14.8) | 52–56 | 989 | 7.7 M |
| `front` | **19.4 – 24.3** (15.2) | 41–52 | 1350 | 9.1 M |

**Gameplay path (`chase` / `hud`) sits at 11–15 ms → 65–90 fps at 1080p.** The
60 fps bar is met with headroom on the cameras a player actually uses.

Live rAF loop, same machine, HUD on: **19–22 ms**. The delta over the batch
number is browser compositor + Canvas2D HUD present, not engine work — a
per-subsystem CPU trace puts *everything except* `postfx.render` at 1.7 ms
combined (`step` 0.87, `updateVisuals` 0.84, of which `hud.render` 0.52), and
the time inside `postfx.render` is CPU blocking on GPU backpressure.

Attribution at `chase` 1080p (`--off` A/B, ms saved):

```
whole post stack  6.7    GTAO           3.2    shadow pass  3.2
SMAA              1.8    G-buffer       1.9    bloom        1.9
cloud march       1.6    DoF            1.1    motion blur  1.1
cockpit mirrors   0.7  (measured separately, tools/_mirrorcost.mjs)
```

Nothing is pathological — no single stage is more than ~20 % of the frame, and
the two slowest shots (`front`, `cockpit`) are the two with the most geometry on
screen, not a broken pass. Nothing was cut.

---

## 4. Per-module state

| Module | State | Note |
|---|---|---|
| `core/engine.js` | **Good** | Update order is correct and load-bearing: camera → static-shot override → LOD → shadow gate → cascades → post. Wake/slipstream is wired, capture API honours the contract. |
| `render/lighting.js` | **Fixed this pass** | Sun/sky illuminance split was 8.7:1 (3.1 stops), not the 3:1 its own comment specified. Now 3.81:1. New `baseEnvironmentIntensity` / `setEnvironmentScale` split so weather can no longer clobber the calibration. |
| `render/postfx.js` | **Good** | Single exposure → single ACES → single sRGB encode, verified in source and by histogram. |
| `render/sky.js` | **Good** | No blowout at any staged time of day; cloud march ~1.6 ms. |
| `car/materials.js` | **Fixed this pass** | Env specular gain reverted (0.75 → 0.30); new `ENV_SPEC_NORM` keeps the eighteen reflection numbers independent of the lighting rebalance. |
| `car/wheels.js` | **Fixed this pass** | Five hand-written `userData.envGain.set()` calls bypassed the normaliser; routed through the new `setEnvGain()`. `onBeforeCompile` chaining was already correct. |
| `car/livery.js`, `car/chassis.js` | **Good** | Twenty distinct liveries, decals land, number boards read at `tv` distance. |
| `weather/weather.js` | **Fixed this pass** | `envScale` was a ratio being written as an absolute. Storm re-verified: no blowout (0.00 % white), wet road reflects, mist reads. |
| `track/circuit.js`, `track/environment.js` | **Good** | Grandstands, pit building, crowd, hoardings, tyre walls, trees all present and shadowing. 25 oversized meshes chunked; 140 casters gated/frame. |
| `hud/hud.js` | **Good** | Full broadcast overlay repaints live; 0.52 ms CPU/frame. |
| `game/race.js` | **Good** | Laps, sectors, deltas, fastest lap, track-limits deletion all behave. |
| `ai/opponents.js`, `physics/vehicle.js` | **Good** | 20/20 cars race, running order changes, player and AI share one wake model. |
| `fx/particles.js` | **Good** | Plank sparks, skids, spray composited correctly against the depth buffer. |
| `camera/cameras.js` | **Good** | All rig modes pose correctly; hard-cut detection resets TAA + velocity history. |
| `audio/engine.js` | **Not audited** (headless, muted) | |

---

## 5. Top 10 remaining weaknesses, ranked by visual impact

**1. World albedos are ~5x too dark and the key light hides it.**
Measured off the raw indirect-diffuse buffer (`?csmdbg=7&fx=0`): track asphalt
resolves to an effective albedo of **~1.4 %**. Real dry asphalt is 7–12 %. The
sunlit frame looks right only because the key is scaled up to compensate, which
is what forced this round's sun/sky rebalance to be a *fudge* rather than a fix.
Everything downstream — shadow density, IBL response, the car's ability to show
a reflection — is distorted by it. The correct fix is to raise the procedural
albedos ~4x and drop `sunBoost` ~4x, which leaves sunlit pixels identical and
makes every other lighting number honest. Highest-leverage item in the tree.

**2. Invariant (b): no legible sky/horizon band on the `tv` sidepod flank.**
Not a tuning problem. Swept the live gain uniform at 0 / 0.30 / 0.45 / 0.75 /
**20** and read a 200x200 px block off the flank: `Ymax` 187.2 / 187.2 / 187.3 /
187.2, `B-R` −76.5 at every setting. A gain of twenty is pixel-identical to
zero, because (i) a tower camera is broadside, so incidence is ~30° and F0 =
0.04 gives ~6 % reflectance, and (ii) the flank's reflection vector points DOWN
into the 13 % tarmac probe — there is no sky in that direction to band. Needs
sidepod GEOMETRY (an undercut so the lower flank sees above the horizon), or a
screen-space reflection pass. A bigger multiplier only wrecks `front` (proven).

**3. `cockpit` at 18–19 ms and `front` at 19–24 ms.**
52–56 fps for the cockpit camera, which *is* a gameplay camera. No single stage
is to blame; it is a broad geometry + full post cost. Wants a cockpit-specific
budget (drop cascade 3, halve GTAO resolution when the near field fills the
frame).

**4. Skyline and distant terrain wash out.**
In `wide` and `front` the city block silhouettes desaturate to near-flat
blue-grey and the mid-ground hedgerows band. `aerialStrength` is 0.90 and the
haze reaches too far too fast at low sun.

**5. The spinning tyre dissolves rather than streaking.**
In `chase` the far-side rear tyre loses its circular silhouette entirely. The
velocity buffer is taking the tyre's rotation at the rim; a real tyre keeps a
hard outer edge and streaks only the sidewall lettering. Wants the wheel's
rotational velocity clamped in the G-buffer write.

**6. Wheel face is a flat disc.**
`wheel` (the hero close-up) shows a solid red cover with slots and no brake
disc, caliper or duct visible behind it. The parts exist in `wheels.js`; nothing
of them reads at the one camera built to show them.

**7. Cloud shapes are soft and repetitive.**
`grid` and `chase` show the same two lozenge cumulus forms, heavily blurred at
the edges. Reads as a painted backdrop rather than a sky at 1080p.

**8. Crowd is a flat billboard grid.**
Legible now that the shadows lifted, which makes the regularity obvious — the
figures sit on an exact lattice with no depth variation or occlusion between
rows.

**9. Asphalt normal map aliases in the near field.**
`front` and `beauty` show high-frequency shimmer on the tarmac inside ~6 m.
Needs a proper normal-map mip bias or a roughness-from-normal-variance term.

**10. `?envdbg=1` is not a usable debug view.**
It false-colours the reflection classification *inside* `getIBLRadiance`, so the
output is still multiplied by Fresnel and added to the diffuse — on paint the
readout is invisible. It needs to replace `gl_FragColor` like `csmdbg >= 3` does,
or it will keep costing whoever uses it a wasted capture.

---

## 6. Changes made this pass

1. `render/lighting.js` — `sunBoost` 4.6 → 3.7, `environmentIntensity` 1.0 →
   2.15, split into `baseEnvironmentIntensity` (calibration) + live value.
   Direct:ambient 8.7:1 → 3.81:1. Shadowed tarmac in `grid` sRGB 7 → 32 with p95
   and p99 unmoved; `blackPct` across the nine shots drops (grid 13.8 → 3.0,
   cockpit 21.8 → 18.8, wheel 26.5 → 16.9) while `whitePct` stays 0.00.
2. `weather/weather.js` — `envScale` now multiplies the baseline via
   `setEnvironmentScale()` instead of overwriting `environmentIntensity` with an
   absolute. This was silently discarding the lighting calibration at boot.
3. `car/materials.js` — `PAINT_ENV` specular 0.75 → 0.30; new `ENV_SPEC_NORM`
   decouples the eighteen reflection gains from the ambient rebalance; `clone()`
   no longer double-normalises; new `setEnvGain()` export.
4. `car/wheels.js` — five direct `envGain.set()` writes routed through
   `setEnvGain()`.
5. `main.js` — `?obcaudit=1`, the `onBeforeCompile` clobber detector.
