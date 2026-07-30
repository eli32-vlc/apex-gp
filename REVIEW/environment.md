# Review findings — environment

Files you own: `src/track/environment.js`

14 findings (3 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/track/environment.js

**Defect:** The catch fence renders as a row of naked hooked poles standing in the grass with absolutely nothing between them — visible clearly in the `grid` frame right of the track and along the whole barrier in `wide`. The mesh texture is 50 mm aperture / 4 mm wire = ~12% coverage on a 512 tile per 0.8 m of fence. Beyond ~40 m one tile subtends about a pixel, the mip chain averages to a flat 12% alpha of a 0x6e747a tint, and the result is under 2% contrast against grass or sky. The `smoothstep(5.0, 34.0, camDist)` near-fade is solving the near-field problem and doing nothing for the far field, which is where the fence spends most of its screen area.

**Prescribed fix:** Add the opposite ramp: multiply alpha by an obliquity + distance term so that as the wire becomes sub-pixel the effective coverage rises toward what a real fence shows at a grazing angle — `a *= 1.0 + 2.2 * smoothstep(40.0, 160.0, vApexCamDist)` clamped to 1, plus a `1/max(0.25, abs(dot(viewDir, normal)))` factor. Better still, drive it off the mip level (`textureQueryLod`) so the compensation tracks the actual footprint. Then darken the wire tint to ~0x4a5056; galvanised chain-link at 150 m photographs as a distinctly grey-brown screen you cannot see individual wires in, not as clear air.

## 2. [FATAL] src/track/environment.js

**Defect:** Pit crew and marshals are flat single-colour billboard cut-outs — a torso silhouette with no arms, no legs, no head detail, no shading, one solid saturated fill each (red, blue, yellow, magenta, green). At the ~40 m camera distance of the `grid` shot they read unmistakably as paper shapes standing on the tarmac, and several are rotated edge-on so they vanish to a line. This is the single most amateur element in the build.

**Prescribed fix:** Either remove them entirely from the grid/pit staging (an empty pit lane is far better than this) or replace with a low-poly capsule-and-limb figure: torso + head + two arms + two legs, ~120 tris, one InstancedMesh, per-instance colour for team kit, plus a per-instance random yaw and a two-pose (standing/crouching) variant. They must cast shadows. If you keep billboards, they need a real painted sprite with limbs and internal shading, a soft AO blob at the feet, and camera-facing yaw-only billboarding.

## 3. [FATAL] src/track/environment.js

**Defect:** The pit garages are pitch-black rectangular voids in a flat dark extruded wall — no interior, no cars, no equipment, no roller doors, no interior lighting, no depth. The team signage above each bay is a flat pastel colour swatch (mint, pink, tan, teal, lilac) with no logo, wordmark or text, which reads as an unfinished colour test. The whole facade is one extrusion with no pillar depth, fascia, gutter or reveal.

**Prescribed fix:** Give each bay a 2 m deep recess with a back wall, a floor at pit-apron height, a dim interior fill (a cheap emissive back panel is enough), a rolled-up door soffit and a visible mechanic gantry silhouette. Put the team name through the same painter you already use for hoardings — you have `fabric()` and the decal atlas, so a wordmark on a garage fascia is nearly free. Add pillar boxes that protrude ~0.3 m from the wall plane so the facade catches side light.

## 4. [MAJOR] src/track/environment.js

**Defect:** The main grandstand's crowd is a band of tiny multicoloured confetti pixels behind a black void — no seat rows, no aisles, no stair runs, no front safety barrier, no railings, no roof underside structure, no fascia signage, no big screen, no hospitality. The stand silhouettes as a bus shelter (white truss + flat black soffit). In `wide` the only spectators anywhere are a clump of ~200 coloured dots on a far bank.

**Prescribed fix:** Build a stepped seating deck (riser geometry, ~40 cm rise per row) so the crowd sits on visible tiers, add two vertical aisles per stand with a different tread colour, a 1.1 m front barrier with an advertising band, and instance the crowd sprites at a spacing that matches the seat pitch so they line up in rows rather than scattering. Crowd sprites need at least 3× their current screen height and a bob animation with per-instance phase. Duplicate the stand at two or three more corners and add marquees, camera towers and camper-van clusters on the banks — an F1 wide shot has no spectator-free 300 m stretch.

## 5. [MAJOR] src/track/environment.js

**Defect:** Barriers are a featureless grey extruded band with hoarding panels stuck on the face — no Armco corrugation, no bolt lines, no vertical support posts, no panel-to-panel joints, no concrete base, no debris-fence footing. In the `gstand` crop it reads as a single kilometre-long strip of grey ribbon, which is the second-biggest reason the trackside looks unfinished after the fence.

**Prescribed fix:** Model the actual profile: three-wave Armco is a 12-point extruded cross-section (~750 mm tall) and costs nothing as a merged ribbon; add a 0.15 m square post every 2.0 m as an InstancedMesh, and break the ribbon into 4 m panels with a 20 mm dark seam at each joint (a UV-driven dark band is enough). Where the corridor calls for TecPro, use the interlocking block silhouette with a visible strap line. Give the metal `brushedMetal()` maps with anisotropy along the extrusion so it picks up a horizontal sheen streak.

## 6. [MAJOR] src/track/environment.js

**Defect:** Aerial perspective is a uniform milky white lift with no height falloff and no colour shift. In `wide` the verge at 80 m and the open field at 600 m differ by less than 0.1 in luminance, so all depth cues collapse and the background looks like it is behind frosted glass rather than receding. The far hills, the woodland band and the city skyline all sit at essentially one value (~0.72–0.78), and the skyline itself is a single flat pale-cyan silhouette with no per-building or per-band variation.

**Prescribed fix:** Make the fog exponential in height as well as distance (`density * exp(-y / H)` with H ≈ 400 m) so ground-level haze thickens with distance while the sky stays clean, and give it a directional in-scatter term tinted toward the sun colour so the haze is warm looking toward the sun and blue away from it. Then explicitly value-separate the depth bands: near hills at 0.55 luminance, mid woodland 0.65, far woodland 0.72, city 0.80, and give the city 2–3 distinct depth bands with slightly different tints so towers overlap each other rather than living on one plane. Add faint vertical facade banding to the tower silhouettes.

## 7. [MAJOR] src/track/environment.js

**Defect:** Trees are one repeated lollipop silhouette in one hue with flat lighting. Every canopy in `wide` and `gstand` has the same rounded profile, the same lime-to-dark vertical gradient, the same height, no lean, no visible trunk on most, and no shadow. The hedgerows behind them are dark sausages laid in perfectly straight parallel rows — an unmistakable instancing pattern.

**Prescribed fix:** Author 4–6 distinct `foliageSprite` silhouettes (poplar, oak, willow, conifer, scrub) and pick per instance; randomise scale ±35%, yaw fully, and lean up to 6 degrees. Give each canopy card a light/shadow split driven by the sun direction in the shader (a simple hemisphere dot on a fake spherical normal is enough) so the sun side reads brighter — flat-lit cards are the reason these look like broccoli. Break the hedgerow rows with a per-row random walk of ±4 m laterally and random 8–20 m gaps for gateways, and put a farm track through the field.

## 8. [MAJOR] src/track/environment.js

**Defect:** There is no gravel trap and no asphalt run-off anywhere in the three shots. Every corner exit is grass straight to the barrier, with the verge, the margin and the barrier line all at exactly constant width for the whole visible corridor — three perfectly parallel concentric ribbons, which reads mechanical. The verge-to-field boundary is a dead-straight hard line between a saturated lime and a duller olive with no blending at all.

**Prescribed fix:** `corridorAt` already returns a `type`; actually vary it — asphalt run-off at the fast corners (a large paved apron with its own white boundary line and a different asphalt `wear` value), gravel at the slow ones, grass elsewhere — and modulate `runoff`/`margin` widths with a low-frequency noise on `s` so the corridor breathes by ±30%. Blend the verge-to-field seam over 2–3 m using a noise-thresholded vertex-colour mask rather than a hard geometric edge, and add a scuffed, dirt-stained 40 cm strip immediately outboard of the white line where cars run wide.

## 9. [MAJOR] src/track/environment.js

**Defect:** Hoardings repeat a strict 7-panel loop — VORTEX / VELOCE / OCTANE / FORGE / MERIDIAN / PRIMA / LUMEN — in identical order, with every panel the same width. In the `wide` frame the sequence is legible twice in one view, and in `gstand` the same march continues to the horizon. The artwork itself is good, which makes the repetition more obvious.

**Prescribed fix:** Randomise the panel sequence per barrier chunk from a seeded shuffle rather than a modulo index, and vary panel widths across three sizes (2 m / 3 m / 4.5 m) so the joint rhythm breaks up. Add non-sponsor panels to the pool — plain team colour blocks, a circuit-name panel, a bare Armco section, a marshal access gate, a TV-camera cutout — so roughly one panel in six is not an advert. Also mirror or vertically flip a fraction of them.

## 10. [MAJOR] src/track/environment.js

**Defect:** Marshal posts, control huts and pit trolleys are untextured blockout geometry: flat dark grey boxes with no windows, doors, panel lines or signage, and single-quad roofs whose two triangles are visible as a value split with a blown silver highlight. The pit equipment is literally white cubes with a lid.

**Prescribed fix:** These are metres from the barrier and read at every camera. Give the huts `concrete()` maps, a window aperture with a dark glass insert and a frame, a door, a marshal-post number decal, a corrugated roof profile (a 6-point extrusion), a fascia and a downpipe. Trolleys need a wheel base, a lid handle, a team colour band and a tyre stack next to them. Roofs should be at least two spans with a ridge so the highlight breaks.

## 11. [MINOR] track/environment.js

**Defect:** Kerbs read as flat painted ribbon. At 3x the red/white transitions are 4-6 px soft ramps, the white is a flat grey-white with no aggregate, no dirt and no rubber pickup, and there is no visible rib relief or inter-rib shadow line despite `kerbStripe({ ribs })` existing. In F1 24 a kerb at that distance shows individual raised ribs each casting a hard shadow, plus black tyre scrub on the leading edge.

**Prescribed fix:** Increase `normalScale` on the kerb maps and add real rib geometry (or a parallax ridge) so each rib casts its own shadow line; sharpen the stripe boundary in `kerbStripe` to a ~1-texel transition and raise anisotropic filtering; overlay a rubber-scrub decal on the track-side third of every kerb.

## 12. [MINOR] src/track/environment.js

**Defect:** TecPro/water barriers in the `wide` foreground are unweathered primary-plastic red and blue at full saturation, evenly spaced at identical intervals, with no shading variation, no dirt, no scuffs and no strap detail — they read as toy building blocks and they are the most saturated objects in an otherwise desaturated frame.

**Prescribed fix:** Desaturate the base colours by ~25%, add a grime gradient darkening the bottom third, scuff the leading corners, and jitter spacing by ±0.15 m and yaw by ±3 degrees. Add the black strap/bolt line that runs across a real TecPro stack.

## 13. [MINOR] src/track/environment.js

**Defect:** Mown stripes on the open field are ~20 m wide, change direction mid-field with a visible seam, and generate a strong diagonal moiré in the mid-distance in both `wide` and `gstand`. The 158 m parcel mosaic boundary shows as a hard-edged diagonal tan band that reads as a texture seam rather than a field edge.

**Prescribed fix:** Drop the stripe period to 4–6 m (an agricultural mower cut, not a golf fairway), keep the contrast under 8% in luminance, and clamp the amplitude to zero beyond ~250 m so the stripes fade out before they can alias. Give each parcel its own stripe azimuth but separate parcels with a hedgerow, ditch or fence line so the direction change has a visible cause instead of being a naked seam.

## 14. [MINOR] src/track/environment.js

**Defect:** A flat, fully saturated cyan rectangle sits on the barrier in the `wide` frame with no shading, no frame and no depth — it reads as a stray UI element composited into the world rather than a blue flag or a signage board.

**Prescribed fix:** If it is a flag panel, give it a pole, a hem, a fabric material (`fabric()` is right there), a shading term and the flag's actual proportions; if it is a sign, give it a frame, a bracket and a matte painted material. Nothing in a photographed circuit is unshaded flat cyan.
