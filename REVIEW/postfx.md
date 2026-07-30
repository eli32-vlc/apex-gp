# Round-4 findings — postfx

Files you own: `src/render/postfx.js`

5 findings (1 fatal).

## 1. [FATAL] src/render/postfx.js (MOTION_BLUR_FRAG / settings.motionBlur)

**Defect:** The chase-locked hero car is smeared. The McGuire classification fix landed (the code comment even claims 'a chase-locked car ... stays pin sharp') but the frame does not show it — the car is as soft as the road. Root cause is the near-field ceiling: maxPixelsFrac 0.033 x 900 x nearFactor 1.0 = ~30 px, and at the car's ~8 m depth the grade barely reduces it (k~0.99). Any residual camera-spring yaw/pitch relative to the car therefore gets amplified to up to 30 px of smear on the subject, plus shutter 0.50 x shutterTrim 1.19 = 0.595 (a 214-degree shutter, well past the 180-degree cinematic standard).

**Prescribed fix:** Two changes. (1) Tag the player car's meshes (userData.isEgoSubject) and clamp their velocity-buffer output to <=2 px in the g-buffer prepass material, so the subject is sharp by construction regardless of camera spring. (2) Drop shutterTrim to 1.0 (shutter 0.50 = 180 degrees) and cut maxPixelsFrac to ~0.016 (~14 px at 900p, which is where F1 24's onboard actually sits); compensate for lost ground streak by raising nearFactor's reach (gradeNear 2.0) rather than by raising the ceiling. Re-capture chase and confirm the wing endplate edge and the '16' are crisp.

## 2. [MAJOR] src/render/postfx.js (motionBlur far grade + dof.farField)

**Defect:** The whole deep field is mush. farField {coc: 2.6, start: 55, end: 420} plus farFactor 0.10 leaves the 150 m grandstand crowd as coloured noise with no individual figures and the hoardings horizontally streaked to illegibility (see /tmp/r3h-stand.png). At 333 km/h a 200 m object subtends sub-pixel motion over a 1/60 s shutter — this is grossly over-applied. F1 24 keeps the chase-cam background essentially sharp and reserves DOF for replay/photo mode.

**Prescribed fix:** Set dof.farField.coc to ~1.2 and push start to 120 m for the chase/hud camera modes (keep the 2.6 for hero/beauty/wheel, where it looks excellent). Drop motionBlur.farFactor to 0.05.

## 3. [MINOR] render/postfx.js

**Defect:** Pale circular bokeh blobs scattered across the tarmac in shots/r3-world-tv.png and /tmp/ch_l.png. They sit on the road surface, are the same size everywhere regardless of depth, and read as lens smudges or dirt on the sensor rather than as airborne dust.

**Prescribed fix:** If these are dust particles they need depth-correct sizing (`fx.setViewport` per the contract) and a much lower alpha; if they are a DOF bokeh kernel artifact, they are firing on in-focus pixels and the CoC threshold needs raising.

## 4. [MINOR] src/render/postfx.js (neighbourMax dilation) + src/fx/particles.js

**Defect:** Velocity dilation ghosting: dark translucent smears bleed off the car's silhouette onto the tarmac either side of it in shots/r3-motion-hud.png. Separately, flat grey discs (tyre-smoke sprites) sit on the road near the car reading as soft grey blobs rather than smoke.

**Prescribed fix:** Ghosting should shrink substantially once the ego-subject velocity clamp from the fatal finding lands; if any remains, weight the neighbour-max tap by a depth-similarity term so a far tile cannot dilate over a near silhouette. For the sprites, add a soft alpha falloff and reduce sprite size so they do not present as hard discs.

## 5. [MINOR] src/car/wheels.js + src/render/postfx.js

**Defect:** No readable rotational wheel blur in any motion frame. At 333 km/h the tyres in shots/r3-motion-hud.png are formless dark blobs — you cannot tell they are rotating, only that they are soft, and the yellow sidewall band does not resolve as a continuous spun ring. In F1 24 the spun tyre is one of the loudest speed cues.

**Prescribed fix:** Once the car body is clamped sharp, exclude the wheel meshes from that clamp so they retain their true rotational velocity in the g-buffer, and make sure the wheel's per-vertex velocity uses the spin transform rather than only the hub's rigid motion. The sidewall lettering should smear into a ring while the tyre's silhouette stays hard.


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
