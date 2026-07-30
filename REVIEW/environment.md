# Round-4 findings — environment

Files you own: `src/track/environment.js`

6 findings (1 fatal).

## 1. [FATAL] track/environment.js

**Defect:** The main straight has no grandstands and no crowd. shots/r3-world-grid.png — the defining establishing shot of the whole product — has a bare green field occupying the entire right third behind a single hoarding ribbon and a catch fence, and nothing but the pit building on the left. In shots/r3-world-wide.png the entire panorama contains one marshal hut with a canopy and a single one-pixel-deep strip of crowd sprites at the far corner (crop /tmp/w_far.png): the spectators stand in a flat line on open grass with no stand, no tiering, no roof, no terrace — it reads as a strip of confetti.

**Prescribed fix:** `Grandstands` must be placed along the start/finish straight on both sides, not only at the one corner. And the crowd needs depth: build the terrace as stepped rows (at minimum 8-12 risers) so the sprite band has real vertical extent and self-occludes, rather than a single instanced row at one height. A grass bank with a scatter of sprites at varying Y is an acceptable cheap alternative for the outfield, but the pit straight needs actual tiered structures.

## 2. [MAJOR] track/environment.js

**Defect:** Obvious instancing in the pit crew. Crop /tmp/g_pit.png from shots/r3-world-grid.png shows every orange marshal in an identical running pose and every blue crew member in an identical standing pose — two silhouettes copy-pasted across the whole pit lane, all facing the same way.

**Prescribed fix:** Add at least 4-6 pose variants per crew type and randomise limb rotation per instance from `rngFor('env/pitcrew')`. Cheapest credible version: keep one mesh but jitter the per-instance yaw, a small lean and a shoulder/arm bone offset so no two silhouettes match.

## 3. [MAJOR] track/environment.js

**Defect:** The pit boxes are blown flat white. In /tmp/g_pit.png each pit box is a uniform pure-white rectangle at clipping with zero texture, zero shading and zero markings — no team logo, no box number, no equipment, no tyre sets, no wheel guns, no pit gantry. They read as sheets of paper laid on the tarmac, and they are the brightest thing in the frame.

**Prescribed fix:** Drop the pit-box albedo to a worn concrete/painted-line value (~0.55 linear, not 1.0) using `paintedLine({ wear })` rather than a flat white material, stencil the team name and box number into each, and scatter tyre stacks, a wheel gun trolley and a fuel rig per box (the trolley and barrel assets already exist elsewhere in the frame).

## 4. [MAJOR] track/environment.js

**Defect:** Terrain-to-track transitions are razor-straight geometric seams. In /tmp/w_c2.png the grass meets the tarmac on a single hard pixel line with no verge, no dirt spill, no gravel scatter and no grass overhang. Same in shots/r3-world-grid.png where the lurid green field meets the concrete on a perfectly clean edge. The run-off in shots/r3-world-wide.png is a flat untextured beige band with a sharp boundary at both edges.

**Prescribed fix:** Blend the edge in the ground shader: a 0.3-0.6 m band where the grass albedo/roughness lerps into a dirty tarmac tone driven by a noise mask, plus a row of alpha-tested grass cards straddling the seam so the silhouette is broken. Give the sand run-off actual gravel maps (`gravel()` already exists at 1.5 m worldSize) with tyre-drag ruts near the track edge.

## 5. [MINOR] track/environment.js

**Defect:** Hoarding ribbon in shots/r3-world-wide.png is washed out with large blank white panels and unreadable smeared text (crop /tmp/w_fg.png: a lone "A", a big empty white slab right of "LUMEN", "VALCVON ZENITH" illegible). The same boards read perfectly in shots/r3-world-tv.png, so this is a mip/LOD problem, not an art problem.

**Prescribed fix:** The board atlas is mipping down to white. Generate the hoarding texture with a padded atlas and explicit mip chain that preserves the mean colour of each panel, or fall back to a per-panel flat team colour beyond ~120 m instead of letting the text mip toward white.

## 6. [MINOR] track/environment.js

**Defect:** The foreground guardrail in shots/r3-world-wide.png is perfectly uniform — identical post spacing, identical rail segment, one flat grey tone, duplicated as two dead-parallel runs. No dents, no dirt streaks, no colour variation, no sponsor wrap.

**Prescribed fix:** Vary post spacing by a few percent per instance from a seeded rng, add a dirt/rust gradient at the base of the rail in the material, and break the run every ~30 m with an access gate or a marshal opening.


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
