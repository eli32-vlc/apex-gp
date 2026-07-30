# Round-4 findings — circuit

Files you own: `src/track/circuit.js`, `src/textures/procedural.js`

1 findings (1 fatal).

## 1. [FATAL] textures/procedural.js (asphalt) + track/circuit.js

**Defect:** The road surface is a periodic diamond crosshatch, not asphalt. Crop /tmp/tv_asp.png from shots/r3-world-tv.png at 3.5x shows a perfectly regular diagonal lattice covering the entire tarmac — it reads as woven fishnet — plus two dead-straight horizontal hairlines that are the texture tile boundaries. There is no aggregate, no chip, no tar seam, no rubber build-up on the racing line, and no marbles off-line, at a distance where the car fills half the frame. In shots/r3-world-chase.png the near tarmac is a completely uniform grey-brown with zero structure, and there is a hard straight tonal STEP running diagonally across it where the lane strips meet (visible again in /tmp/w_cars.png as a razor boundary just inboard of the white line).

**Prescribed fix:** Three separate things. (1) The diamond lattice is a normal-map kernel with a diagonal bias repeating at ~0.5 m screen scale — either the normalScale is far too high for the view distance or the aggregate noise is a regular grid rather than a Worley/blue-noise point set; swap the aggregate layer to `worley` from rng.js at 3-5 mm cell size and drop normalScale until the weave stops reading. (2) The straight seam lines are the 4 m `worldSize` tile edge showing through; break it with a second UV set at an irrational repeat ratio (e.g. 1.0 and 0.37) blended by a low-frequency mask, or rotate the detail octave per-tile. (3) Add the missing macro layer entirely: a darker rubbered band following `circuit.racingLineOffset(s)` widening under braking, lighter aged tarmac off-line, and longitudinal paver joints every ~4 m, painted into the road's vertex colours so they cost nothing.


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
