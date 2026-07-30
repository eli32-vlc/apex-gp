# Round-4 findings — chassis

Files you own: `src/car/chassis.js`

5 findings (0 fatal).

## 1. [MAJOR] src/car/chassis.js

**Defect:** Front and rear suspension members render as thin round sticks of uniform diameter (clearest in the beauty and sidepod crops, where the links are 2-3 px pencils). Real F1 wishbones are high-aspect aerofoil sections at roughly 10:1 chord:thickness and are one of the car's strongest visual signatures; there is also no inboard rocker or pushrod, so the linkage never reads as a mechanism.

**Prescribed fix:** Extrude each link along a flattened symmetric aerofoil section — chord 60-75 mm, max thickness 12-18 mm — with the chord line aligned to the airflow (roughly car-longitudinal, slight nose-down rake on the upper wishbone). Add the pushrod and the inboard rocker/torsion-bar assembly visible under the chassis top. Give them the gloss-carbon material so the wide flat faces catch a highlight.

## 2. [MAJOR] src/camera/cameras.js (CockpitInterior) + src/car/chassis.js (halo)

**Defect:** No halo pillar in the cockpit view. MOUNTS.cockpitEye is y 0.910 but the halo apex is y 0.786, so the eye sits ABOVE the hoop and the pillar never enters frame (/tmp/r3c-halo.png shows clean sky where the pillar must be). The top black band is a soft-edged helmet aperture mask with no structure — it reads as a vignette texture, not geometry. The central halo pillar is the single most recognisable feature of a modern F1 cockpit cam.

**Prescribed fix:** Drop cockpitEye to y ~0.78 so the halo apex and its central pillar band the frame, and stop hiding the halo from the cockpit render. The code comment at cameras.js:92 says the driver can't see the track at 0.80 — that means the tub rim / nose proportions need lowering too, which is the real bug. Also give the aperture mask a hard geometric edge instead of a feathered one.

## 3. [MINOR] src/car/chassis.js

**Defect:** Head-on, the nose is too narrow and too round in cross-section — a ~150 mm bullet that reads as a 2014-16 car. The 2022+ regulation nose tip is a flattened trapezoid roughly 250-300 mm wide with a squared blunt end and a defined lower chamfer.

**Prescribed fix:** Widen the tip section to ~260 mm, flatten the underside, and add the chamfered side ridges so the head-on silhouette is a trapezoid rather than a circle. Keep the yellow chevron mapped to the new wider face.

## 4. [MINOR] src/car/chassis.js

**Defect:** The pale light-grey block under the nose tip in shots/r3-car-front.png reads as an untextured default material against the black nose, sitting at the exact focal centre of the frame. Flagged last round, still present.

**Prescribed fix:** Assign it the matte-black nose-pylon / carbon material it should have.

## 5. [MINOR] src/car/chassis.js

**Defect:** In the tv profile the rear wing sits too low relative to the engine cover and is short in chord, and there is no beam wing under it and no DRS actuator pod. In the chase view the whole rear assembly — mainplane, endplates, diffuser — is uniformly matte with no sheen on any of it in full sun. There is also no rear rain light in the crash structure.

**Prescribed fix:** Raise the mainplane toward the legal height so it clears the airbox, lengthen the chord, add the beam wing and the DRS actuator fairing, and add the red rain light. Once the env fix above lands the rear surfaces will pick up sheen automatically.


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
