# Review findings — chassis

Files you own: `src/car/chassis.js`

8 findings (3 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/car/chassis.js — buildFrontWing(), FW_HALF_SPAN (line 54)

**Defect:** The front wing is the wrong shape and illegally large, which is the biggest single silhouette error. Three separate faults: (a) `FW_HALF_SPAN = 0.985` gives a 1970 mm span against the 1800 mm reg, so the tips stand ~85 mm outboard of each front tyre's outer face — measured in `r2-car-front.png` the wing spans 565 px against 440 px across the tyre outer edges, i.e. 128% of track. Real F1 the wing is visibly NARROWER than the tyres. (b) `e.roll` reaches 1.05 rad (60°) on element 4, applied over `smooth(0.70, 1.0, a)` — the outer 30% of the span, which is what turns the stack into a banana. (c) The topmost element sits at y = 0.220 + 0.094 = 0.314 and the endplate top at 0.330, against the 250 mm height cap, so the stack is ~30% too tall and silhouettes as a slab.

**Prescribed fix:** Set `FW_HALF_SPAN = 0.900`. Cap `e.roll` at 0.34 on the top element (0.12 / 0.20 / 0.27 / 0.34 across the four) and tighten the roll ramp from `smooth(0.70, 1.0, a)` to `smooth(0.90, 1.0, a)` so the upsweep happens only in the last 100 mm against the endplate. Rescale the element staircase y from (0.046, 0.100, 0.158, 0.220) to (0.040, 0.082, 0.126, 0.172) and pull the endplate outline's top from 0.330 to 0.248. Then move the nose forward relative to the wing: the nose tip at z = -3.020 currently sits BEHIND element 1's leading edge at z = -3.105, which inverts the defining modern-F1 read. Push NOSE's first station to z = -3.180 and keep the wing leading edge at -3.105 so the nose tip projects ~75 mm ahead of the mainplane.

## 2. [FATAL] src/car/wheels.js — _cornerLinks() material assignment / src/car/chassis.js buildSuspensionFairings()

**Defect:** The rear suspension reads as bare polished aluminium slats. Cropping `r2-car-wheel-brakes.png` at (950,230)-(1400,420) shows two pale silver-white blades next to one correctly dark navy blade at the same corner — so links are landing on different materials. `_cornerLinks()` never sets `l.bare`, so every wheels.js link should be `carbonMatte`; the silver ones are therefore coming from `chassis.js buildSuspensionFairings()` landing in a metal bucket. The mixed silver/navy pair is exactly the 'wooden dowels bolted to the car' failure the comment at line 1092 claims was fixed — it is still shipping, just from the other module.

**Prescribed fix:** Audit which bucket `buildSuspensionFairings()` writes into and force it to `carbonMatte` (its UVs must go through `matteUV`, not raw extrude UVs, or the weave will stretch). On a real car every wishbone, track rod and pushrod is a carbon fairing; the only bare metal in that area is the rod-end spherical bearings and the pushrod's threaded adjuster, which are 20 mm details. If you want a metal accent, add a short `l.bare` insert at 0.9 < t < 1.0 of each link rather than skinning whole members.

## 3. [FATAL] src/car/chassis.js — buildHalo(), central pylon rows

**Defect:** The halo front pylon reads as a disconnected floating black stub. The pylon lofts from y = 0.398 to 0.756 at z ≈ -0.70, but the tub top deck at that z is at yTop ≈ 0.598, so only 158 mm of it is above the skin and the intersection is a hard unfaired boolean — the `collar` sphere at line 1044 is placed at y 0.738, i.e. at the TOP joint, leaving the bottom joint raw. In the cockpit crop it reads as a chamfered black box hanging in mid air ahead of the driver with a visible notch, not a structural member. On a real car the single central pillar is the most legible thing in a front three-quarter view.

**Prescribed fix:** Add a second fairing at the bottom joint: a swept fillet where the pylon meets the deck, blending over ~120 mm of z and ~40 mm of y, matching the deck's local surface normal. Extend the pylon's visible portion by starting the loft at y = 0.560 with a wide chord (0.210) that necks down to 0.114 at the hoop, so the taper reads as load path. And rake it: the real pillar leans forward ~18° from vertical; the current -0.700 → -0.756 gives only 9°.

## 4. [MAJOR] src/car/chassis.js — POD stations / buildSidepodInlet() / buildLouvres()

**Defect:** The sidepod reads as a smooth red canoe. The POD table has a genuine undercut (`waist` 0.62 → 0.35 → 0.85) and there is a `buildSidepodInlet` and a `buildLouvres`, but in every capture none of it is legible: the inlet mouth is not visible as a dark rectangular aperture, the undercut tunnel entrance over the floor is not visible as a shadowed void, and the downwash ramp on top of the pod does not catch a separate highlight from the flank. The cause is a combination of the flat paint (above) and no ambient occlusion in the concavities — GTAO is clearly doing nothing at car scale, there is no darkening in the inlet throat, under the pod shoulder, or around the halo base.

**Prescribed fix:** Bake a per-vertex or per-texel AO term into the body ormMap R channel for the undercut region (v 0.05–0.18 and v 0.32–0.45 on the flanks) rather than relying on screen-space GTAO, which at this radius cannot see a 250 mm cavity. Separately, deepen the inlet: give the throat 180 mm of visible depth with a dark `carbonMatte` interior and a distinct chamfered lip, and make the ramp break a hard crease — the current `nTop` superellipse exponents of 5.4–5.6 round the pod shoulder into a single continuous curve, so there is no edge for a highlight to run along. Drop the top exponent to ~3.2 with a separate crease row.

## 5. [MAJOR] src/car/chassis.js — buildRearWing() endplates / buildDiffuser() / buildRearEnd()

**Defect:** The rear of the car reads as an air-conditioner. In `r2-car-chase.png` the diffuser is a bank of full-width HORIZONTAL slats spanning the rear track, and there is a visible X-shaped truss between the rear wheels that looks like exposed go-kart frame. The rear wing endplates are two plain flat navy planes with zero specular variation — precisely the 'one uniform navy slab' failure the contract warns about at §5 chassis, just in matte rather than gloss. The DRS gap is not visible, and the beam wing is completely lost.

**Prescribed fix:** A 2022+ diffuser is ~1050 mm wide (not full track) with 4–5 VERTICAL strakes and a central kick-up — rotate those slats 90° and cut the width to match RW_HALF_SPAN. Delete or fully enclose the X-truss; nothing structural is exposed there on a real car. For the endplates: they are large near-flat surfaces edge-on to the sky, so give them a crease — the `curl` function currently only flicks the top trailing corner and tucks the bottom; add a longitudinal strake crease at y ≈ 0.62 running the full chord so a highlight line separates upper from lower, and put the louvre bank (already built, five gills at line 953) on the OUTBOARD face where the camera can see it rather than flush at hs + 0.016. Open the DRS gap to a visible 15 mm at the flap leading edge.

## 6. [MAJOR] src/car/chassis.js — buildDriverBody(), buildCockpit()

**Defect:** The driver is a floating helmet in a hole. No shoulders, no arms, no gloved hands on the wheel, no six-point harness, no headrest padding relief, no yellow-edged extraction handles. `buildDriverBody` exists but contributes nothing legible — the cockpit crop shows a plain black rounded coaming and then void. Any F1 25 close pass shows the driver's shoulders filling the opening and the harness webbing crossing the chest.

**Prescribed fix:** Add the three things a viewer actually registers at chase/wheel distance: (1) shoulders — a 380 mm-wide loft filling the opening from y 0.52 to 0.66, in a fireproof-fabric material (use `fabric()` from procedural.js, roughness ~0.85, sheen 0.4); (2) harness — four 50 mm webbing straps over the shoulders and across the chest, on a `decal` plane so they cost nothing; (3) headrest — the padded surround at the rear of the opening needs the real stepped profile with a distinct roughness (~0.9, no clearcoat) so it separates from the carbon coaming. Gloved hands can stay out at this LOD but the wheel rim should be visible.

## 7. [MINOR] src/car/chassis.js — buildHelmetShell(), buildVisor()

**Defect:** The helmet is a smooth low-poly sphere with a painted-on visor band. No aero fin on the crown, no chin bar, no brow air intakes, no visor bottom lip or tear-off tabs, no HANS collar. The crown silhouette shows visible faceting. The visor aperture reads as black paint rather than recessed tinted glass — no thickness, no separate reflection.

**Prescribed fix:** HELMET_R 0.142 at the current sphere segmentation is under-tessellated for a shot where the helmet spans 200+ px; bump segments so the silhouette is smooth at 1600x900. Add the four silhouette features that make a helmet read as F1: a 90 mm crown fin, a chin bar with the central intake, two brow vents, and a HANS collar ring at the base (the last one also hides the sphere/shoulder seam). Recess the visor 6 mm and give the glass its own mesh with `iridescence` (already configured on the glass material at line 363) plus a visible 3 mm edge thickness.

## 8. [MINOR] src/car/chassis.js — capture framing dependency, buildSuspensionFairings / camera/cameras.js wheel pose

**Defect:** The `wheel` shot — contractually 'tight front wheel / suspension / brake detail' — shows zero suspension. The camera sits front-outboard of the front-left wheel, so the wheel itself occludes every wishbone, track rod and pushrod at that corner, and the only linkage in frame belongs to the rear-left corner. Whatever the suspension modelling quality, the shot cannot show it. (Reporting, not fixing — the pose lives in a module I do not own.)

**Prescribed fix:** Move the wheel pose ~35° rearward and ~120 mm higher so the camera looks down the front of the wheel INTO the upper wishbone plane and across the top of the cover, which is the standard F1 24/25 wheel-detail framing. That single change also puts the disc glow and the duct mouth on-camera.
