# Review findings — wheels

Files you own: `src/car/wheels.js`

3 findings (1 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/car/wheels.js — buildWheelCoverGeometry() / coverPlaneX()

**Defect:** The mandated 2022+ aero wheel cover reads as an open twelve-spoke alloy wheel with a hex nut in the middle. The comment at line 528 admits the slots were made 'wide enough that the disc, caliper and duct read through them' — but in `r2-car-wheel-brakes.png` the aperture is ~65% open, the visible spoke webs are thinner than the gaps, and you can see sky, track and the red bodywork straight through the wheel. From 3 m a real F1 cover is a near-solid dished disc in one team colour.

**Prescribed fix:** Invert the open/solid ratio: keep twelve slots but cut each to ~40% of its current angular width and confine them to the annulus between 0.55·RIM_RADIUS and 0.85·RIM_RADIUS, so the hub boss and the outer 15% are solid. Widen each spoke web to ≥2x the slot width. Then dish the cover face ~14 mm inward toward the hub with a rolled outer lip (the lip is already there at line 576, it just has nothing to sit on) so the form catches a rim highlight. Delete the exposed hex nut from the outboard face — a modern F1 wheel nut sits behind a flush captive centre cap, not proud of the cover.

## 2. [MAJOR] src/car/wheels.js — buildBrakeDiscGeometry() / buildBrakeDuctGeometry() / discMaterials glow

**Defect:** The brake internals do not fill the wheel and the glow clips to pure white. With `?brakes=1` the visible glow is two small blown-out white blobs occupying ~15% of the wheel aperture, with no colour gradient at all — no cherry red, no orange-to-yellow radial ramp, no rim of cooler carbon at the disc edge. Real F1 discs are 328 mm in a 720 mm tyre, i.e. the disc should fill roughly 70% of the 457 mm rim opening, and hot carbon-carbon glows deep orange (~1000 K), never white.

**Prescribed fix:** Two things. Scale the disc so its outer diameter is 0.164 m radius (328 mm) against RIM_RADIUS 0.2286 — check `buildBrakeDiscGeometry` isn't sizing off a smaller reference. Then fix the ramp: the blackbody LUT at line 874 is being driven past the top of its range and the result is above the bloom threshold, so it clips. Clamp peak emissive so the hottest texel lands at ~1.15 linear (just over the 1.25 bloom threshold at its brightest ring, not 5x it), and make the glow a RADIAL gradient — hottest at the friction band 0.72–0.98 of disc radius, near-black at the bell — so it reads as a ring through the cover slots rather than as a flare.

## 3. [MINOR] src/car/wheels.js — buildBrakeDuctGeometry()

**Defect:** There is no brake duct visible from outside the wheel. Modern F1 front corners carry a large sculpted duct inlet ahead of the wheel and a full drum fairing, both of which are prominent in any wheel-detail shot. `buildBrakeDuctGeometry` exists and the drum is a 0.194 m cylinder swept through a partial arc, but at the front-outboard camera angle of the `wheel` shot none of it registers — the aperture behind the cover shows only sky.

**Prescribed fix:** Extend the drum's swept arc so it closes the aperture from the viewer's side (the current T0/TL leaves the front-outboard sector open specifically so the disc reads, but that sector is exactly where the camera sits). Better: keep the mouth open but back it with the internal turning vanes (already built at line 759) plus a dark inner shroud, so the aperture reads as machined depth instead of as a hole. Add the forward-facing duct inlet scoop ahead of the wheel centre — it is the most recognisable front-corner detail after the wishbones.
