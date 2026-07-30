# Round-4 findings — lighting

Files you own: `src/render/lighting.js`

2 findings (2 fatal).

## 1. [FATAL] render/lighting.js

**Defect:** The racing surface never receives a directional shadow. Verified, not guessed: `shots/_r3dbg-grid.png`, `_r3dbg-tv.png` and `_r3dbg-wide.png` captured with `?csmdbg=2` (red = lit, blue = shadowed) show the tarmac, pit lane and run-off rendered 100% red in all three shots, while car bodies and the tyre-wall barrier show blue self-shadowing — so casters ARE in the map and the receivers are 100% lit. `receiveShadow = true` is correctly set on the road meshes (circuit.js:1130, 1529, 1744; environment.js:3522), so the flags are not the problem. Consequence: in shots/r3-world-grid.png twenty cars and ~40 pit crew cast nothing at all; in shots/r3-world-chase.png the player car, the three cars ahead, the grandstand and every tree cast nothing. The faint smudge left of each grid car is GTAO, not a cast shadow — it is formless and detached from the contact patch, and the same detached blob appears left of the rear tyre in shots/r3-world-tv.png with a visible gap between tyre and smudge.

**Prescribed fix:** Debug the receive path on near-horizontal surfaces specifically. Prime suspect is the normal-offset term the header itself flags: on a ground plane with a high sun the offset is applied along +Y, i.e. straight toward the light, so it pushes the receive sample above any caster whose shadow-space depth delta is smaller than the offset — which is every wheel contact patch and most of the floor. Bisect it: set the normal offset to 0 and re-capture `grid` with `?csmdbg=2`; if the tarmac goes blue under the cars, the offset is the bug and it needs to be scaled by the cascade texel size AND clamped by (1 - N·L) so it vanishes on surfaces facing the light. Second suspect is `l.shadow.bias = -0.00008` at lighting.js:225 being overwritten per-cascade at line 689 by `-worldBias / (far - c.near)` with `far` = 4000 (line 224) — that divisor makes the effective world bias ~4000x too large and would push every ground receiver out of shadow. Fit `shadow.camera.far` to the actual cascade box depth, not 4000.

## 2. [FATAL] src/render/lighting.js + src/car/materials.js

**Defect:** No environment specular on any painted or carbon surface, in any shot. Root cause is concrete: lighting.js:272-273 builds the PMREM source scene as `envScene.add(sky.envMesh)` and NOTHING else — no ground, no track, no grandstand — so the car's IBL has an empty lower hemisphere. materials.js then compensates for the resulting grazing-angle sky smear (documented at materials.js:312-319, 'the nose rendered as a silver-pink smear') by crushing the specular IBL gain via apexEnvGain.y. That treats the symptom: the paint gets its colour back but loses every reflection, so the flank in r3-car-tv.png is a pure diffuse gradient with no horizon in it.

**Prescribed fix:** Put a ground in the PMREM scene: add to `envScene` a large disc or inverted hemisphere at y=0 with the track's albedo (~0.055 linear neutral) plus a warm-grey band from 0 to ~8 deg elevation standing in for barriers/grandstand. Then restore the specular gains this file was originally authoring — paint clearcoat ~1.0, gloss carbon ~1.2-1.5, titanium ~1.7. With a dark lower hemisphere the grazing-angle nose reflects dark ground instead of sky, so the smear that forced the crush does not recur, and the flanks get the mirrored horizon that is the single biggest AAA tell.


---
# REGRESSIONS logged this round (all modules — fix any that are yours)

- ASPHALT DETAIL LOST. r2's tarmac (shots/r2-world-wide.png, r2-world-tv.png) had tonal patchwork, tar-crack networks and skid marks. r3's is a flat featureless wash — in shots/r3-world-chase.png the 3 m of road directly in front of the camera has literally zero visible texture, and in shots/r3-world-tv.png the only structure present is the tiling artifact itself.

- ASPHALT TILE SEAMS INTRODUCED. shots/r3-world-tv.png shows two dead-straight horizontal hairlines running clean across the road surface (visible around 1/3 and 2/3 up the tarmac area) — these are texture repeat boundaries and did not read in r2.

- SKY EMPTIED ON THE ESTABLISHING SHOTS. r2-world-wide.png had a genuine cloud layer; r3-world-wide.png has a near-featureless pale wash with one faint wisp top-left, and r3-world-tv.png shows no sky at all. Ironically grid and chase clouds got much better — the improvement did not reach the wide/tv sky.

- HOARDINGS WASHED OUT IN WIDE. In r2-world-wide.png the advertising ribbon was dense and fully populated. In r3-world-wide.png large stretches are blank white panels with smeared or missing text ("LUMEN", a lone "A", a big empty white slab right of centre) — it reads as unfinished placeholder art.

- TRACKSIDE INTEREST LOST IN WIDE. The blue/red tyre-wall stacks that gave r2's foreground run-off something to look at are gone in r3, replaced by a flat untextured beige sand strip and a bare grey concrete band.

- Wheel material craft went DOWN. r2's rim was a multi-spoke wheel with a legible carbon-twill weave on the spokes, a gold hex centre-lock nut, and a visible brake disc + caliper with real depth and parallax behind the spokes. r3 replaced it with a flat maroon aero cover: geometrically more correct for 2022+ regs, but it has no weave, no metal, no specular highlight anywhere on it, a smooth featureless dome instead of a centre-lock nut, and it hides all the brake hardware behind an opaque plate. Net visual quality lost — see shots/r2-car-wheel.png vs shots/r3-car-wheel.png at the same crop.

- Carbon edge speculars on the front wing lost definition. The r2 wing crop shows a crisp bright trailing-edge highlight and a clearly legible 2x2 twill across the element surface; on the equivalent r3 surfaces the weave only resolves in the brightest lit patches and the surface is otherwise a flat value. Carbon is now bimodal — near-black in shadow, light neutral grey when lit — which reads as plastic, not pre-preg.

- The light-grey block under the nose tip (visible dead-centre in shots/r3-car-front.png, the untextured-looking pale rectangle below the yellow chevron) was called out last round and is still there. It is smaller and darker than in r2 but still reads as a default material sitting in the darkest, most focal part of the car.

- HERO CAR SHARPNESS. The chase/HUD car is now motion-blurred to background softness. Measured mean gradient over the car region: r2 19.83 -> r3 12.82 (-35%). Carbon weave on the rear wing pylon, panel lines and the wing mainplane edge that were all clearly visible in shots/r2-motion-chase.png are gone in shots/r3-motion-chase.png. This is a direct inversion of the brief (near ground smeared, CAR CRISP).

- HERO CAR EXPOSURE/SEPARATION. Mean luma over the same car region fell 68.6 -> 34.3. The car is now a dark silhouette that barely separates from the tarmac; last round it was clearly lit with readable red/blue livery.

- GLOBAL FRAME SOFTNESS. Background gradient energy also dropped (12.02 -> 9.78 on the trackside band). Distant grandstand crowd, hoardings and hills are mushier than r2. The frame reads soft rather than fast.

- MINIMAP LOST INFORMATION. r2 had S1/S2/S3 sector markers and a 'CIRCUIT MAP' label under the track outline; r3 has neither. Sector state is no longer readable from the map.

- NEW GHOSTING ARTIFACTS. shots/r3-motion-hud.png has translucent dark smears bleeding off the car's silhouette onto the tarmac either side of it (around x 620-700 and x 900-1050, y 550-700), plus flat grey out-of-focus discs scattered on the road near the car. Neither existed in r2.
