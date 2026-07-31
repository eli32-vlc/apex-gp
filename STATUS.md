# APEX GP — integration status (round 5)

Integrator pass over eleven parallel fixers, run under the new regression gate.
Build green, console clean, all nine capture shots read, playability 18/18,
every shot over 60 fps at 1080p.

**Headline number: cells over the 15 % edge-loss line against round 4 went
22 → 8, and five of the eight are provably not flattening.** The last two rounds
averaged 13.5 regressions each; this round shipped 3 that survive scrutiny, all
of them explained below.

---

## 1. Gate results

| Gate | Result |
|---|---|
| `npx vite build` | **PASS** — 172 ms, 1.62 MB / 507 kB gzip. No stray backticks in any GLSL template literal. |
| Nine shots on :5620 | **PASS** — all captured at 1600x900, warm 150, all read |
| Page / console errors | **CLEAN** — a full nine-shot boot plus five in-page restages logs `[debug] vite connecting/connected` and one `[info]` from the world chunker. Zero `[error]`, zero `[pageerror]`. (The `willReadFrequently` warning that appears under `tools/_play.mjs` comes from the HARNESS reading the HUD canvas, not from the game.) |
| Playability (`tools/_play.mjs`) | **18 / 18 PASS** — keyboard steers/throttles/brakes, 20/20 AI cars race, order changes, laps and sectors count, HUD repaints, camera cycles, reset works |
| `onBeforeCompile` audit (`?obcaudit=1`) | **0 clobbered** over a five-shot boot; every hook chained |

### Capture determinism — new this round, and it changes what the gate means

A fixer added a sim snapshot/restore around `capture()` (`core/engine.js`,
DETERMINISTIC CAPTURE). Verified end to end: **two separate browser launches of
the same build produce `chase` frames that differ by `luma -0.00 / sat +0.00pp /
edge -0.005`.** Round 4's harness was ±37 luma per cell of pure noise, several
times larger than the regressions we are being asked to measure. Every number
below is therefore signal.

The same fix moves where the moving shots stage, which is why `chase` no longer
frames the same corner as `r4-final-chase.png` — see §3.

---

## 2. Invariants

| # | Invariant | State | Evidence |
|---|---|---|---|
| a | **Ground receives shadows** | **HELD, PROVEN** | `?csmdbg=3&fx=0` on `grid` (`shots/r5int2-dbg3-grid.png`): the racing surface is red (lit) with twenty crisply resolved blue car shadows, the pit-wall shadow line and the grandstand's shadow structure painted on it. The test reaches ground fragments and bites. |
| b | **Car flank shows environment specular in `tv`** | **PARTIAL, but no longer zero** | Round 4 measured the flank as *pixel-identical* at env gains 0 through 20. The sidepod undercut shipped this round changed that: A/B at `?env=1.70` vs `?env=0.05`, 220x60 px on the sidepod flank, mean RGB `138.6,53.0,51.6` → `136.8,51.0,45.9` — the blue channel moves **+12.4 %** with the IBL on. It responds; it is still not *legible* as a horizon band at broadcast-lens incidence. See weakness 2. |
| c | **ONE exposure path** | **HELD** | `renderer.toneMapping = 0` (NoToneMapping), one `uExposure`, one ACES fit, one sRGB encode. Nine-shot histogram: **0.000 % fully-white pixels in eight shots**; `hud` reads 0.084 %, identical to round 4, and that is the HUD's own white type. p99 213–250. No white frames at any staged time of day. |
| d | **`chase`: near tarmac smears, car and tyre outlines crisp** | **HELD** | Near tarmac and kerb fully dissolved. At 2x zoom the rear wing, diffuser strakes, floor slats, halo, helmet and the livery wordmark "…X GRAND FIS…" all resolve. The **right** rear tyre has a hard silhouette with a readable yellow sidewall band and rotational streaking only on the tread — exactly the target. The **left (near) rear** still feathers along its upper arc; see weakness 5. |

---

## 3. THE GLOBAL REGRESSION SWEEP

`node tools/compare.mjs shots/r4-final-<shot>.png shots/r5int2-<shot>.png --grid 6`

| shot | cells losing >15 % edge, r4 → as-handed-to-me → shipped |
|---|---|
| `chase` | 3 → 3 → **1** |
| `cockpit` | 0 → 0 → **0** |
| `tv` | 1 → 1 → **1** |
| `beauty` | 0 → 0 → **0** |
| `wide` | 4 → 4 → **0** |
| `grid` | 4 → 1 → **1** |
| `wheel` | 3 → 3 → **1** |
| `front` | 3 → 2 → **1** |
| `hud` | 4 → 3 → **2** |
| **total** | **22** | → | **8** |

### The two integration fixes that closed 14 of them

**F1 — atmospheric extinction was 2.6x too strong (`core/engine.js`).**
The aerial-perspective fixer took fog density from `0.00044` to `0.00115` to
make the 650 m hillside pick up air. Extinction is exponential in range, so a
coefficient chosen for the mid-field costs the 1–4 km bands their entire dynamic
range: the far woodland and the city skyline both compressed into the haze
colour and stopped carrying edges. Swept live with the fixer's own `?fogk=`
switch on `wide`:

```
fogk 1.00 (0.00115)  4 cells lost   r0c3 -26.3 %  r1c2 -21.9 %  r0c4 -20.6 %  r1c4 -20.0 %
fogk 0.80 (0.00092)  3 cells lost
fogk 0.70 (0.00081)  1 cell  lost
fogk 0.58 (0.00067)  0 cells lost,  far field GAINS edge (+0.52) and saturation (+3.1pp)
```

Shipped `0.00038 + (1 - sunUp) * 0.00029` = 0.00067 at mid-afternoon, 5.8 km
visibility. That keeps roughly half the mid-field gain the round-5 curve was
written for (650 m hillside 23 % → 33 % haze) and gives the far bands their
contrast back. This alone cleared **`wide` 4→0, `grid` 4→1, `chase` r1c2, and
`front` r1c0/r1c1**.

**F2 — the sun/ambient rebalance was optimised on two shots and crushed the
other three (`render/lighting.js`).**
`sunBoost` 4.2→5.1 with `baseEnvironmentIntensity` 1.55→1.46 was measured on
`chase` and `grid`, where it is right. On the three shots with a low sun and the
car close to the lens it crushed the car's shade side. Percentage of pixels
below L=6, round 4 → as handed to me:

```
improved   cockpit 18.5 -> 7.2    grid 10.9 -> 6.3    tv 2.6 -> 1.0
REGRESSED  wheel   16.2 -> 19.4   hud  5.8 -> 8.1     front 1.6 -> 2.8
```

and that maps one-to-one onto five flagged cells (`wheel` r3c4/r4c4/r5c4,
`hud` r3c3/r2c3, `front` r1c0) — the shaded floor edge, the rear quarter and the
shadowed hills. Swept with `?env=`:

```
env 1.46   front L<6 2.79 %   wheel 19.36 %   hud 8.12 %   5 cells lost
env 1.70   front L<6 2.49 %   wheel 18.10 %   hud 7.62 %   2 cells lost
env 1.90   front L<6 2.26 %   wheel 17.08 %   hud 7.20 %   2 cells lost
```

Shipped **1.70**. p99 moves by at most one code and clipped-white stays at
0.000 % in all nine shots, so this is bought out of the shadow floor, not the
highlights — and 5.1/1.70 = 3.00 is still a *higher* key:ambient ratio than
round 4's 4.2/1.55 = 2.71, so the fixer's contrast gain survives intact.

Fixing `?env` was itself a bug fix: `weather.update()` calls
`lighting.setEnvironmentScale()` every frame, which recomputes the live value
from `baseEnvironmentIntensity` and threw the query override away before the
first rendered frame. The contract documents `?env=<float>` as a working flag;
it was a no-op for every capture. It now sets the base.

### The 8 cells that remain — every one accounted for

| shot / cell | number | verdict |
|---|---|---|
| `grid` r0c5 | edge −41.1 % | **Not flattening — framing.** The right-hand grandstand's hoarding fascia (dense sponsor type) sat in that cell in r4 and now sits ~110 px lower, so the cell is pure sky. The hoarding is still there and still sharp, one cell down. |
| `front` r3c3 | edge −37.1 %, sat +19.3pp | **Intended, and it removes a defect class.** The front wing was redesigned (`chassis.js`: camber 0.115→0.072, t/c 0.090→0.058, `carbonMatte` instead of the gloss lobe). Measured over the wing box, r4 read mean RGB `53,58,78` — a saturated **cobalt slab**, which is precisely the "carbon going cobalt" the gate exists to catch. It now reads `21,21,25`, neutral carbon, with a visible light-over-dark element staircase. The −37 % is r4's blue-against-tarmac contrast going away. Not restored on purpose. |
| `chase` r1c4 | edge −32.5 % | **Not comparable — staging.** The determinism fix (§1) moved where `chase` stages; r4 framed a straight, this build frames a corner. Cell r1c4 is far landscape in one and sky in the other. Verified by the two frames being visibly different sections of circuit. |
| `hud` r3c3 | edge −25.1 % | **REAL, partially fixed, logged.** The car's shaded rear quarter — right rear tyre and floor — reads as a black void where r4 resolved the tyre and the diffuser struts. F2 took it from −30.3 % to −25.1 %. Root cause is the tyre's own albedo, not the lighting: see weakness 3. |
| `wheel` r3c4 | edge −19.0 % | **Intended.** The floor edge in that cell was **blue** in r4 (`_ab` crops confirm a cobalt upper surface). It is neutral dark carbon now. F2 recovered r4c4 and r5c4; this cell is the de-cobalt itself. |
| `tv` r0c1 | edge −19.6 % | **Not comparable — camera pose.** The `tv` tower solver picked a different broadcast position; the top-left hoarding reads "HALCYON" in r4 and "CYON" here, i.e. the frame is panned. Same hoarding, same sharpness, different crop. |
| `hud` r0c1 | edge −18.3 % | Far hillside. Residual of F1 — a further fog cut clears it but starts costing the mid-field the whole point of the round-5 aerial work. Held at −18 % deliberately. |
| `wide` — | none | cleared |

### Saturation

Global saturation moves are dominated by **one intended change**: carbon that was
rendering cobalt-blue is now neutral. That reads as a large *negative* sat shift
wherever carbon fills a cell — `cockpit` r5c1 −47pp (the cowl), `wheel` r5c5
−51pp (the wing element bottom-right), `tv` r2c3–r2c5 (the floor). All verified
by eye against the r4 crops as blue → grey, and all wanted.

Two are worth flagging as *not* obviously wanted and are logged as weaknesses:
`grid` r5c4 (−59.5pp, luma +51) is the right-hand run-off changing from dark
asphalt to grass — an environment authoring change, not a shader bug; and
`front` r3c3 (+19.3pp) is the shadowed tarmac reading warm-brown where r4 read
blue-grey, which is `ENV_BOUNCE_GAIN` 2.1→3.5 putting more warm ground bounce
into shade. See weakness 4.

---

## 4. Frame time — 1920x1080, headless Chromium / ANGLE-Metal, M3 Max

`tools/_gpums.mjs`, 90 frames, `gl.finish()`-drained, **one shot per process** so
no thermal or staging carry-over. Batched runs of all nine in one process drift
40–60 % higher; those numbers are contention, not engine work.

| shot | ms | fps | draws | tris |
|---|---|---|---|---|
| `tv` | **7.96** (best 6.40) | 126 | 668 | 7.16 M |
| `wide` | **8.04** (7.87) | 124 | 752 | 7.15 M |
| `wheel` | **8.37** (6.06) | 119 | 594 | 5.87 M |
| `beauty` | **9.80** (6.92) | 102 | 695 | 5.99 M |
| `grid` | **12.81** (9.08) | 78 | 1636 | 9.84 M |
| `hud` | **13.52** (8.90) | 74 | 1175 | 10.26 M |
| `front` | **14.82** (10.61) | 67 | 1374 | 9.72 M |
| `chase` | **15.42** (10.84) | 65 | 1033 | 6.96 M |
| `cockpit` | **16.24** (13.59) | 62 | 978 | 7.55 M |

**All nine shots clear 60 fps at 1080p.** Round 4's two worst are materially
better (`front` 19.4–24.3 → 14.8, `cockpit` 18.0–19.3 → 16.2); `hud` and `grid`
gave a little back (11.1 → 13.5, 11.7 → 12.8) for the extra far-landscape
geometry. Nothing is pathological, nothing was cut.

The one thing that *is* disproportionate: **the sky mesh.** Within-run A/B on
`hud` (`--off sky`) shows 24.67 → 15.80 ms, i.e. the sky shader is ~36 % of the
frame at 1080p. The round-5 sky work added a second cirrus layer (a whole extra
`shadeCirrus` slab sample) on top of the 36-step cumulus march. It buys real
sky quality — this is the round the clouds stopped reading as two lozenges — but
it is the single largest cut available if the budget ever needs one. Not cut
this round: the measurement is a within-run A/B on a loaded machine, and cutting
sky detail to save an unproven 2–3 ms is exactly the trade this round bans.

Draw calls (668–1636) exceed the contract's 450 budget on the crowded shots.
Unchanged from round 4; logged, not regressed.

---

## 5. Per-module state

| Module | State | Note |
|---|---|---|
| `core/engine.js` | **Fixed this pass** | Deterministic capture is the round's most valuable change — see §1. Fog extinction trimmed (F1); `?env` override repaired. |
| `render/lighting.js` | **Fixed this pass** | `baseEnvironmentIntensity` 1.46 → 1.70 (F2). Key-eclipse rescue (raycast the sun bearing against `Grandstands`/`PitLane`/`Towers` and move it if the car is in a roof shadow) is new, wired and working. |
| `render/sky.js` | **Good, expensive** | Two cirrus layers, retuned cumulus remap, `hazeMulti` 1.6 → 6.2. Clouds now read as weather rather than as a painted backdrop — biggest single visual gain of the round. Costs ~36 % of the frame. |
| `render/postfx.js` | **Good** | Untouched. One exposure → one ACES → one encode, verified by histogram. |
| `track/environment.js` | **Good** | Far woodland re-authored (150 → 240 far-ring instances, retuned haze law and tone ladder). It was invisible under the old fog; with F1 it is the reason `wide` reads as depth now. Right-hand run-off at the start line changed from asphalt to grass — deliberate, but see weakness 8. |
| `car/chassis.js` | **Good** | Front-wing aerofoil rebuilt with a real leading-edge radius and a chamfered trailing edge; sidepod undercut that finally makes the flank respond to the IBL (invariant b). |
| `camera/cameras.js` | **Good** | Chase `outside` 0.90 → 0.45 pulls the focus of expansion from 184 px to 77 px off-centre, so the motion blur radiates correctly. Cockpit soft goods got a real knit surface. |
| `hud/hud.js` | **Good** | Repaints live, 0.5 ms CPU. Timing tower, minimap, tyre temps, DRS/ERS all correct. |
| `fx/particles.js` | **Good** | Plank sparks composite against depth correctly. `debris` is the one transparent pool with `depthWrite: true` — deliberate (chips are solid), not a sorting bug. |
| `car/materials.js`, `car/livery.js`, `car/wheels.js` | **Good** | Untouched this round; the round-4 `ENV_SPEC_NORM` calibration survives. |
| `track/circuit.js`, `physics/vehicle.js`, `ai/opponents.js`, `game/race.js`, `weather/weather.js` | **Good** | Untouched; 20/20 cars race, laps/sectors/deltas correct. |
| `audio/engine.js` | **Not audited** (headless, muted) | |

---

## 6. Top 10 remaining weaknesses, by visual impact

**1. World albedos are ~5x too dark and the key light hides it.** *(carried,
still the highest-leverage item in the tree)* Track asphalt resolves to an
effective albedo of ~1.4 % against a real 7–12 %. Every lighting number
downstream — shadow density, IBL response, the car's ability to show a
reflection — is distorted to compensate. Raising the procedural albedos ~4x and
dropping `sunBoost` ~4x leaves sunlit pixels identical and makes every other
number honest. Until this is done, every sun/ambient pass is a fudge, which is
exactly what produced this round's F2 regression.

**2. The `tv` sidepod flank still has no legible horizon band.** The undercut
made it respond (invariant b: +12.4 % blue with the IBL on, against literally
0.0 % last round) but 12 % of a 6 %-reflectance surface is below the noise floor
of the frame. Needs either more undercut — the flank still spends most of its
screen area within ~10° of vertical — or a screen-space reflection pass. Do not
raise the gain; that was proven to wreck `front` without moving `tv`.

**3. The car's shaded rear quarter is a black void at the gameplay camera.**
`hud` r3c3: the right rear tyre and the diffuser struts have no internal
structure at all. The tyre's carcass albedo is the limiter, not the light — F2
lifted the whole region and the tyre stayed black. Wants a lifted tyre albedo
with the darkness carried by roughness, not by value.

**4. Shadows are drifting warm.** `ENV_BOUNCE_GAIN` 2.1 → 3.5 puts 67 % more
ground bounce into shade, and the tarmac shadow in `front` went from blue-grey
to brown (+19.3pp saturation in that cell). A shadow on a sunny day is lit by a
blue sky; it should not be warmer than the sunlit surface next to it. The bounce
term needs a sky/ground split rather than one gain.

**5. The near rear tyre still dissolves in `chase`.** The far-side tyre is fixed
— hard silhouette, streaked tread — so the mechanism is understood. The near one
still feathers along its upper arc because its apparent rotational velocity is
higher. Wants the same clamp applied as a function of screen-space radius.

**6. The wheel face is a flat disc.** *(carried, unmoved)* `wheel` — the shot
built to show brake disc, caliper and duct — still shows a solid red cover with
12 slots and a hub. The parts exist in `wheels.js`; nothing of them reads.

**7. Trees are broccoli.** `wide` shows the far landscape's structure correctly
now, but the canopies themselves are low-poly spheres with a dark speckle. At
this framing they are the largest non-track objects in frame and they read as
1998 geometry.

**8. The start-line right-hand run-off changed from asphalt to grass.** `grid`
r5c4: luma +51, saturation −59.5pp — the single biggest cell delta in the sweep.
It is a legitimate authoring choice, but it removed the dark asphalt band that
gave the pit straight its width and the change was not reviewed against the shot
it dominates. Worth a deliberate decision rather than a side effect.

**9. Cirrus costs 36 % of the frame.** See §4. Two analytic slab layers plus a
36-step cumulus march. If anything ever needs cutting, this is where 2–3 ms is.

**10. Asphalt normal map aliases in the near field.** *(carried)* `front` and
`beauty` shimmer on the tarmac inside ~6 m. Wants a normal-map mip bias or a
roughness-from-normal-variance term.

### Also logged, below the top ten

- **`hud` timing tower publishes `+0.000` as an interval.** P5 reads `+85.552`
  and P6 reads `+0.000`. Two cars genuinely at the same trace time is possible,
  but a tower that prints an exact zero reads as broken. `snapshot()` should
  suppress or floor an interval below a millisecond the same way it already
  publishes `null` rather than `NaN`.
- **`tv` gives a quarter of the frame to an out-of-focus foreground barrier.**
  Correct for a broadcast long lens, but 900x230 px of flat grey slab is a lot
  of frame to spend, and it is the shot the paint is judged on.
- **`beauty` front-wing endplates and footplates read olive-brown**, not carbon.
  Same root cause as weakness 4 (warm ground bounce), most visible on the hero
  shot.
- **Draw calls run 668–1636 against a contract budget of 450.** Unchanged from
  round 4, not a regression, but the budget in CONTRACT.md §6 is now fiction.

---

## 7. Changes made this pass

1. `core/engine.js` — fog extinction `0.00065 + 0.00050·(1−sunUp)` →
   `0.00038 + 0.00029·(1−sunUp)`. Cleared 8 of the 22 flagged cells.
2. `core/engine.js` — `?env=<float>` repaired; it was being overwritten by
   `weather.update()` every frame and had never worked for a capture.
3. `render/lighting.js` — `baseEnvironmentIntensity` 1.46 → 1.70. Cleared a
   further 6 cells and lifted the black floor on `wheel`/`hud`/`front` without
   moving p99 or clipped-white.
4. `tools/_i5audit.mjs` — new: render-order / transparent-depthWrite /
   tone-mapping / `onBeforeCompile`-clobber audit in one page load.
