# Round-4 findings — cameras

Files you own: `src/camera/cameras.js`

4 findings (0 fatal).

## 1. [MAJOR] src/camera/cameras.js (chase solver)

**Defect:** Chase framing puts the car too small and too low. In shots/r3-motion-chase.png the car spans only ~28% of frame width (x 560-1010 of 1600) with its mass in the lower third, while the brightest and least-blurred region of the frame is the empty tarmac at the vanishing point. The compositional focal point is not the car. F1 24's default chase puts the car at ~40-45% of frame width.

**Prescribed fix:** Pull the chase boom in ~25% (or narrow FOV by ~6 deg) and raise the look-at target so the car's centre of mass sits nearer y 0.55 of frame height rather than y 0.69. Verify against the r2 framing, which was closer on scale but cut the car off at the bottom edge — you want r2's scale with r3's ground clearance.

## 2. [MAJOR] src/camera/cameras.js (CockpitInterior wheel/dash layout)

**Defect:** The steering-wheel LCD is clipped by the bottom edge of the frame. In shots/r3-motion-cockpit.png the 'KM/H' label and the blue bar under '184' run off the bottom of the 900 px canvas. A cropped instrument cluster reads as a framing accident.

**Prescribed fix:** Raise cockpit.pitch by ~0.03 rad or lower the wheel mount ~25 mm so the full LCD bezel sits inside frame with ~20 px of margin at 16:9. Re-check at 21:9 too.

## 3. [MAJOR] src/camera/cameras.js (mirror render target)

**Defect:** The mirror shows a stripped-down world: flat blue gradient sky with ZERO clouds while the main frame is full of cumulus, flat green grass, no barriers, no hoardings, no grandstand, no crowd, and no cars behind despite being mid-race (/tmp/r3c-mirror.png). It instantly reads as a cheap secondary render.

**Prescribed fix:** Render the mirror RT with the same sky and at minimum the barrier/hoarding layer and opponent cars; cut cost via a lower resolution and an aggressive LOD bias instead of by excluding whole layers. The empty sky is the single biggest tell — include the cloud pass.

## 4. [MINOR] src/camera/cameras.js (CockpitInterior dash) 

**Defect:** Wheel-face details: the shift-LED strip floats above the wheel bezel with a visible gap on the left; unlit LEDs are drawn pre-coloured (dark red, blue) rather than neutral dark grey, which is a giveaway; the LCD content occupies only the left half of a large black rectangle, leaving dead space (/tmp/r3c-dash.png).

**Prescribed fix:** Seat the LED strip flush to the bezel, render unlit segments at ~#1a1a1a neutral, and fill the LCD's right half with a delta or ERS readout so the panel is balanced.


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
