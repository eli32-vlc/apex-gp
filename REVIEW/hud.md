# Round-4 findings — hud

Files you own: `src/hud/hud.js`, `src/game/race.js`

4 findings (0 fatal).

## 1. [MAJOR] src/hud/hud.js (tyre widget)

**Defect:** The tyre panel is the worst element on screen (/tmp/r3-tyre.png). Each corner is three abutting rectangles with a hard 1 px seam, so a tyre reads as three colour swatches rather than a tyre; the value digits sit in dark grey on saturated green (poor contrast) and straddle a seam; the fills are the most saturated, highest-chroma pixels in the entire frame, which inverts hierarchy — tyre temps are the least important readout and are visually dominating a bar that carries speed, gear and DRS. The bottom rainbow strip is an unlabelled legend with two white ticks and no numbers.

**Prescribed fix:** Draw each corner as one rounded tyre silhouette with a thin wear ring on the outside and a single temperature fill; desaturate the ramp by ~40% so it reads as a status colour, not a highlight; set the value in white on the dark panel next to the tyre, not inside it. Delete the rainbow strip or give it numeric endpoints.

## 2. [MINOR] src/hud/hud.js (session banner)

**Defect:** The top-centre 'DRS ENABLED | ALL CARS' pill is a glossy grey button with a light-to-dark vertical gradient and a bright bevel on the top edge (/tmp/r3-drs.png) — the only bevelled, glossy element in an otherwise consistently flat dark panel language. Its type is pale blue-grey on mid-grey, the lowest-contrast text in the frame. 'ALL CARS' is meaningless filler.

**Prescribed fix:** Restyle to match the tower/timing panels: flat #10141a at ~85% alpha, 1 px hairline border, no gradient, no bevel. Set the label in the same condensed bold caps at full white. Drop 'ALL CARS'.

## 3. [MINOR] src/hud/hud.js (minimap)

**Defect:** The circuit outline is a visibly faceted polyline with straight-line kinks (left side of /tmp/r3-map.png), the DRS zone bands overshoot the track line with ragged wobbly edges, 12+ car dots pile into an unreadable clump at the player with no z-ordering, the start/finish tick is a plain white bar, and there is a stray orphan tick artifact at mid-left. Sector colouring and S1/S2/S3 labels present in r2 are gone.

**Prescribed fix:** Resample the circuit polyline to a smooth spline at ~4x the current density before stroking; draw the DRS band as an offset of the same spline so the edges are parallel; z-sort dots by position and shrink non-player dots to 3 px with a 1 px dark outline; restore sector colouring on the track stroke itself (green/yellow/purple) so the lost information comes back without adding a separate widget.

## 4. [MINOR] src/hud/hud.js + src/game/race.js (timing data)

**Defect:** Two visible data-credibility tells. Tower gaps are non-monotonic (+0.647, +0.723, +0.481, +0.762, +1.338) with no column label saying whether they are gaps-to-leader or intervals — as gaps-to-leader this is impossible. In the timing panel, 28.237 + 33.129 + 31.233 = 1:32.599, which matches neither LAST (1:33.210) nor BEST (1:32.564); and S2/S3 show times but empty grey bars while S1 shows a time with a full green bar, which reads as broken rendering.

**Prescribed fix:** Label the tower column ('INT' or 'GAP') and make gaps-to-leader monotonic; drive the sector strip from a single lap record so the three sectors always sum to the lap they belong to, and fill each sector bar proportionally to its own time whenever a time exists.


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
