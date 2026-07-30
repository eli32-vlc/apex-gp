# Round-4 findings — wheels

Files you own: `src/car/wheels.js`

4 findings (1 fatal).

## 1. [FATAL] src/car/wheels.js

**Defect:** The aero wheel cover has zero specular response. In shots/r3-car-wheel.png the cover is ~350 px of flat maroon with not one highlight on it, and in the brakes=1 capture it stays flat matte even with the disc incandescing orange directly behind it. It is the only large surface on the car that is less lit than the rubber next to it. The centre is a smooth featureless dome, and there is no bare-metal rim flange between the tyre bead and the cover face.

**Prescribed fix:** Give the cover the painted-metal material rather than the flat diffuse it currently has: metalness 0, roughness 0.26-0.30, clearcoat 1.0, clearcoatRoughness 0.08, and match its base colour to the bodywork red rather than the current desaturated maroon. Add a separate machined rim-flange ring (metalness 1.0, roughness 0.22, anisotropy on the circumferential tangent) between bead and cover face. Replace the centre dome with a recessed hexagonal centre-lock nut in anodised titanium plus its retaining clip.

## 2. [MAJOR] src/car/wheels.js

**Defect:** No contact-patch flattening and no sidewall bulge on any tyre. Every tyre is a perfect torus meeting the road at a mathematical tangent point — obvious at the r3-car-wheel crop where the tyre is 500 px tall and the bottom of the carcass is still a clean arc. Nothing on the car says 'this object is carrying load'.

**Prescribed fix:** Vertex-displace the lower ~35 deg of the carcass from the live per-wheel normal load already available in physics: clamp the contact arc toward the ground plane so a flat ~180 mm patch forms, and push the sidewall outboard ~10-14 mm at the shoulder over that arc so the bulge reads. Feed the same load into a small tread-width darkening at the patch.

## 3. [MAJOR] src/car/wheels.js

**Defect:** Brake glow is clipped hard to the slot aperture. In the brakes=1 capture the orange incandescence stops exactly at the edge of each turbine slot — no bloom halo around the slots, no warm bounce onto the cover face, the rim barrel, or the tyre inner sidewall. A 700 C carbon disc lights up everything near it; here it lights nothing.

**Prescribed fix:** Push the disc emissive above the bloom threshold so the slots actually spill, and add one small warm point light at the disc centre per wheel (range ~0.25 m, ~2200 K, intensity scaled by the same temperature term that drives setBrakeGlow) so the barrel and inner sidewall pick up the reflected orange. Also let a faint glow leak around the cover perimeter at high temperature.

## 4. [MINOR] src/car/wheels.js

**Defect:** Tread and sidewall share one texture and one roughness — the same fine granular grain runs across both in the r3 wheel crop. A slick tread is a smoother, glossier surface than moulded sidewall rubber, and it also carries scuffing and a greasier centre band.

**Prescribed fix:** Split the roughness: tread ~0.55, sidewall ~0.78. Add faint circumferential scuffing to the tread plus a slightly lower-roughness centre band, and a hint of marbling/pickup at the shoulders.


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
