# Review findings — postfx

Files you own: `src/render/postfx.js`

5 findings (2 fatal). Fix EVERY fatal and major.

## 1. [FATAL] render/postfx.js

**Defect:** `motionBlur.maxPixels: 14` (line 913) and `setShutter(0.42, 13)` cap every pixel's smear at 13 px on a 1600 px frame — 0.8% of frame width. At 95 m/s the near tarmac's true screen velocity is several hundred px/frame, so `clampVel()` throws away ~95% of it. Result: the hud frame at 343 km/h with DRS open has sharper ground texture than a parked car. The clamp is also in ABSOLUTE pixels, so relative smear shrinks with resolution — at 4K the same 13 px is a quarter of the apparent blur it is at 1600. The in-source comment defending this ("40 px reads as a smeared mess") solves the wrong problem: F1 24 smears near ground far past 40 px at 1080p and it reads as speed, not mess, because the ceiling is graded by DEPTH, not global.

**Prescribed fix:** Make the ceiling resolution- and depth-relative. Replace `uMaxPixels` with `uMaxPixelsFrac` and compute `maxPx = frac * uResolution.y`. Grade it inside `clampVel()` by linear depth: `maxPx * mix(1.0, 0.18, smoothstep(4.0, 40.0, z))` — near ground gets ~0.055*height (≈50 px at 900, 59 at 1080, 118 at 4K), the subject at 5-6 m gets ~30 px, the horizon stays under 10 px and readable. Raise `shutter` 0.42 → 0.50 for onboard modes. Bump `TAPS` 15 → 24 once the radius exceeds ~30 px or the streak will band into visible ghosts.

## 2. [FATAL] render/postfx.js

**Defect:** The radial vanishing-point term is dead exactly when it matters. `MOTION_BLUR_FRAG` computes `radial` then does `vc = clampVel(vc + radial); vn = clampVel(vn + radial);` — re-clamping to the same 13 px ceiling. Anywhere geometry velocity is already at the cap (the entire ground plane at racing speed) the radial contribution is mathematically zero. So `engine.js:474` computing `setMotionBlur(0.77)` for the hud shot buys literally nothing. The source comment admits the re-clamp was added to stop streaking and does not notice it nulls the feature.

**Prescribed fix:** Clamp the two terms separately against separate ceilings and sum without a third clamp: `vc = clampVel(vc, geoMax) + clampRadial(radial, radialMax)` where `radialMax ≈ 0.02 * uResolution.y`. The radial term is a pure screen-space zoom that only grows with |toC|, so it cannot streak the frame centre and does not need the geometry ceiling.

## 3. [MAJOR] render/postfx.js

**Defect:** No depth of field anywhere it would sell depth, and where DOF IS on it focuses behind the subject. `dof.enabled` is false for chase and hud (engine.js:673; only turned on for `longLens` and the static hero shots), so a grandstand roof 400 m out and a city skyline render at identical sharpness to a car 6 m away — aerial haze is doing all the depth work alone. In the cockpit frame the opposite failure: the halo hoop ~30 cm from the lens is visibly softer on its lower-left than the red airbox behind it, i.e. the focal plane sits past the nearest object.

**Prescribed fix:** Enable a shallow far-field-only DOF on the onboard modes: `focus = rig.focusDistance`, `aperture ≈ 0.0004`, `maxblur ≈ 0.004` — enough that the far barrier and skyline pick up ~2 px of CoC while the subject stays untouched. For cockpit, clamp `focus` to at least the halo's distance so near-field geometry never enters the blur zone, or force CoC 0 for depth < 0.6 m.

## 4. [MAJOR] src/render/postfx.js

**Defect:** The grade is flat, milky and desaturated. Measured on the three 1600×900 frames: mean saturation 0.207 (`grid`), 0.252 (`wide`), 0.306 (`tv`); p1 luminance lifted to 0.065 (`grid`) and 0.107 (`wide`); true-black coverage 0.18% and 0.09%. Nothing in `wide` or `grid` is darker than 10% grey, so with the shadows also missing there is no dark anchor anywhere in the image and no colour anywhere either — twenty liveries at mean saturation 0.21 is a washed-out frame, not a grade.

**Prescribed fix:** Two separate problems. (1) The lifted floor: your `makeLookLUT` `lift` and the fog are both raising the toe. Pull `lift` to zero and let ACES do the toe; target p1 ≤ 0.02 with 0.5–1.5% of pixels genuinely black. (2) Saturation: raise `fx.settings.saturation` and, more importantly, stop the aerial-perspective term from desaturating the near field — currently the whole frame is being washed, not just the distance. Once the cascades are fixed the shadows will supply most of the missing contrast; re-measure before touching the LUT further, because both changes push the same direction.

## 5. [MINOR] render/postfx.js

**Defect:** Particles and all transparent surfaces are excluded from the motion-blur velocity pass. `_renderGBuffer()` hides anything with `transparent === true` plus every `isPoints`/`isLine`/`isSprite` node, so smoke, spray and haze never receive camera or object blur. In the chase frame the smoke wisp behind the left rear is a crisp puff while everything around it is (weakly) smeared — an obvious sharpness mismatch.

**Prescribed fix:** Render the alpha-blended particle pools into the velocity buffer with `depthWrite: false` and their own velocity varyings, or (cheaper) raise `uCamRel` on the smoke/haze pools so their existing `STRETCH` path smears them along apparent motion the way sparks already do.
