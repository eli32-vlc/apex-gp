# Review findings — circuit

Files you own: `src/track/circuit.js`, `src/textures/procedural.js`

9 findings (1 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/track/circuit.js + src/textures/procedural.js

**Defect:** The dark meandering lines all over the racing surface are not tyre marks, they are `asphalt()`'s tar seam: `smoothstep(0.986, 0.999, ridged(u, v, { freq: 4, octaves: 3, seed: 77 }))` on a 4 m tile, i.e. ridged noise at a ~1 m period, drawn at `l = 0.062` (near-black). Ridged noise produces wandering closed loops and figure-eights, so the finished frame looks like someone doodled on the tarmac in biro — clearest in the `grid` crop where the loops cross the grid slots, and in `wide` where they arc across the full track width. `coarse: 2.1` does not scale this term, so the seam period is independent of the aggregate scale.

**Prescribed fix:** Delete the ridged-noise seam and author paving joints properly. Real F1 tarmac has (a) longitudinal cold joints every 3.5–4.5 m running exactly parallel to the direction of travel, which the circuit ribbon can lay in as thin dark quads at constant `lateral`, and (b) transverse construction joints every 40–80 m. Crack-seal repairs, if you want them, should be nearly straight segments a few metres long, generated as line segments with a small random walk (max ~5 degrees of turn per metre), not from isotropic noise. Then add the missing real marks separately: a dark, slightly glossy rubber band along `racingLineOffset(s)` widening to 3.5 m in braking zones, plus straight paired lock-up streaks at corner entry.

## 2. [MAJOR] src/textures/procedural.js — tyreProfileMap()

**Defect:** Sidewall lettering is mirrored. On the near front tyre in `r2-car-wheel.png` the upper 'APEX' reads reversed ('X3PA'); on the far wheel in `r2-car-wheel-brakes.png` 'MEDIUM' reads reversed. There is also a garbage lowercase string at the lower-left of the near tyre. `wheels.js` builds both a `front`/`rear` geometry and a `frontM`/`rearM` via `mirrorU()` — the mirrored geometry is being used on a side whose text was already correct, so u flips twice on one flank and once on the other.

**Prescribed fix:** Same class of bug as the documented body-UV right-flank trap. Paint the sidewall text into the profile map ONCE, in the orientation correct for the +X flank, then use `mirrorU` only for the geometry (so the tread and shoulder mirror) while re-authoring the text patch after the mirror, or paint two text variants and select by side. Verify by capturing `wheel` and reading both the near and far tyre: every glyph on both must read left-to-right around the circumference, top of glyph pointing outward from the hub.

## 3. [MAJOR] src/track/circuit.js

**Defect:** The `grid` shot has no grid-box markings under the cars at all. The white rectangles that do exist are laid on the pit apron on the far side of the pit wall, and they are solid filled white blocks with no outline style, no position numbers and no wear — they read as sheets of A4 on the road. Twenty F1 cars sitting on unmarked tarmac is a hard tell.

**Prescribed fix:** Lay grid boxes on the racing surface at `gridSlot(i)`: a 2 m × 6 m box drawn as a 15 cm-wide white outline (not a fill) with a 10 cm lateral start bar, the position number painted ahead of each box, and a `paintedLine()` wear pass so the paint is grey-white and scuffed rather than 0.90 albedo. The existing pit-apron blocks should become outlined pit boxes with team numbers, not solid slabs.

## 4. [MAJOR] src/track/circuit.js

**Defect:** Kerbs are effectively continuous around the entire lap. Per corner the code lays an apex kerb from `sIn - 22` to `sOut + 34`, an exit kerb of `clamp(length * 0.55 + 70, 60, 190)` metres, and on slow corners an entry kerb from `sIn - 70`. With 18 corners on the layout that leaves almost no plain track edge, so in `wide` a 1.5 m red-and-white candy stripe runs unbroken down both sides of the frame for 300 m and becomes the dominant graphic element. Real circuits kerb the apex and the first 30–60 m of exit and leave the rest as a white line on tarmac.

**Prescribed fix:** Halve the exit kerb to `clamp(length * 0.3 + 25, 25, 70)`, drop the apex kerb lead-in to `sIn - 8`, and only lay entry kerbs at chicanes and hairpins. Taper the kerb width to zero over the last 4 m at each end (the profile already supports a per-row width scale) so kerbs terminate instead of being cut off square. Introduce variety: negative kerbs at the fast corners you have flagged, a green astroturf strip outboard of the apex kerb, and plain white-line-only edges through the fast sections.

## 5. [MAJOR] src/track/circuit.js

**Defect:** The kerb material carries a regular diamond cross-hatch at roughly 10–12 cm world scale across both the red and the white blocks, so a foreground kerb reads as a quilted rubber mat or a diamond-plate mudflap rather than cast concrete. Confirmed as a material problem, not a post artifact: it is identical with `?fx=0`. It is coming out of the `kerbStripe` height/normal bake, not the albedo — the `rib` term is u-only, so a diagonal lattice should be impossible and something in the normal derivation is generating a cross pattern.

**Prescribed fix:** Dump the generated `normalMap` for `track/kerb-f1` to a PNG and look at it directly — the lattice is in there. Most likely `bakeSurface`'s height-to-normal step is sampling a diagonal cross of taps (or wrapping across the tile in both axes at once) and interacting with `|sin(u·π·18)|^0.6`, whose cusped derivative aliases hard. Fix the derivative to a straight central-difference in u and v, drop the rib exponent from 0.6 to 1.0 so the derivative is continuous, and reduce `mat.normalScale` from 0.55 to ~0.3. The transverse rib pitch of 22 cm is also too coarse: real kerb serrations are ~8–10 cm pitch with 10–15 mm relief.

## 6. [MAJOR] src/track/circuit.js

**Defect:** A 1–2 px lime-olive line runs continuously along the outboard kerb/asphalt junction in the `tv` frame, present with `?fx=0` so it is geometry or vertex colour, not post. It reads as a z-fighting/bleed bug on the highest-contrast edge in the frame.

**Prescribed fix:** The `kerbProfile` ends at `{ lat: width + 0.30, h: -0.075 }`, dipping below the asphalt plane, so the verge ribbon's green vertex colour is showing through the sliver where the kerb skirt undercuts the road edge. Either overlap the kerb skirt under the road ribbon by 8–10 cm with the kerb drawn with a negative polygonOffset (the contract already reserves this for coplanar track decals), or extend the road ribbon 15 cm outboard beneath the kerb so nothing green can ever be geometrically adjacent to the kerb's inner edge.

## 7. [MAJOR] src/track/circuit.js

**Defect:** The racing surface has no history on it: no rubber build-up along the racing line (the `tv` frame is at a corner apex and the tarmac under the car is the same value as the tarmac at the track edge), no dark braking-zone patch, no start-line rubber, no paving lane joints, no repair strips of a different asphalt age, no marbles line outboard of the racing line. It reads as freshly laid, uniformly, everywhere.

**Prescribed fix:** You have `racingLineOffset(s)` and `weather.rubber` already. Drive an albedo/roughness multiplier off the rubber field into the road material's vertex colours or a second detail map: 12–15% darker and roughness down to ~0.55 on a 2.5 m band along the line, widening to 4 m and darker again in the last 80 m before each corner's `sIn`. Add a distinctly darker rubber rectangle across the full width at the start line. Lay a lighter, coarser asphalt patch on 15% of the lap as a repaved section with a visible straight transverse joint at each end.

## 8. [MINOR] src/track/circuit.js

**Defect:** Every white line — track edge, pit fast lane, pit boundary — is razor-sharp at near-full albedo with no wear, no rubber crossing it, no chipping at the edges and no dirt where it meets the tarmac. The `paintedLine()` generator with its `wear` parameter is clearly available and not being used at this level.

**Prescribed fix:** Raise `wear` on the line material, add a 1–2 cm dark grout edge either side where paint meets asphalt, and modulate line brightness along `s` so it is worn faintly grey where cars cross it (corner exits, pit entry) and bright where they do not.

## 9. [MINOR] src/textures/procedural.js

**Defect:** Asphalt shows 10 m-scale blotchy light/dark patchwork in the mid-distance that reads as mould or damp rather than paving. Source is `patch = fbm(u, v, { freq: 3, octaves: 4, seed: 5 })` on a 4 m tile — a ~1.3 m blob — amplified by `l = lerp(l, l * 1.35, wear * smoothstep(0.4, 0.9, patch))`, which at repeat tiling forms a visible clumped mosaic. The aggregate is also coarse: `worley` at 48 × 2.1 = 101 cells over 4 m gives 4 cm chippings where F1 surface aggregate is 10–14 mm.

**Prescribed fix:** Drop the patch amplitude from 1.35× to ~1.12× and lower its frequency to 1.0 so it becomes a gentle large-scale value drift rather than blobs. Raise the aggregate cell count so `coarse: 2.1` lands near 300 cells over 4 m (≈13 mm chips) and bake at 2048 so those chips survive; the fine layer should then sit around 6 mm. Add a low-amplitude longitudinal directional bias to the aggregate so the surface shows the paving direction.
