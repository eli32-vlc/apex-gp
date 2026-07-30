# Review findings — paint

Files you own: `src/car/livery.js`, `src/car/materials.js`

8 findings (1 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/car/livery.js — paintRelief() / bodySurfaceMaps()

**Defect:** Every painted panel is covered in a visible dimple at ~20–35 cm pitch, so the whole body reads as textured plastic or hammered metal rather than clearcoat over carbon. Source: `paintRelief()` adds `gridSample(wob,...) * 0.09` where `wob` is `fbm(u, v, {freq: 7, octaves: 3})`. Body u spans BODY_LENGTH ≈ 5.45 m, so freq 7 is a 0.78 m fundamental and the third octave lands at ~0.20 m; v spans a ~2.4 m circumference so the finest octave is ~0.09 m. That 0.09 amplitude is then pushed through `heightToNormal(..., 3.4)` and only attenuated to 0.65 by normalScale — an effective slope of ~0.2. Real carbon-body panel waviness is ~0.2 mm over 300 mm, a slope of ~0.0007, i.e. about 300x less.

**Prescribed fix:** Split the two effects. Keep the panel-line/gill/fastener bitmap at strength 3.4 (that part is good and reads correctly). Move the waviness onto its own much weaker, much longer-wavelength term: drop `freq: 7, octaves: 3` to `freq: 2.5, octaves: 1` (≈2 m fundamental only, no fine octaves) and cut the amplitude from 0.09 to 0.006. Then add the sub-millimetre orange-peel where it belongs — as an extra fine octave on `flakeNormalMap()`, which is already wired into `paint.clearcoatNormalMap`, so it only shows inside the specular lobe. Target: on a 1600x900 beauty frame the flat of the sidepod must show ZERO visible modulation outside the highlight.

## 2. [MAJOR] src/car/materials.js — paint envMapIntensity / clearcoatRoughness path

**Defect:** The paint has no readable environment reflection. On the sidepod flank there is a broad soft specular rolloff but you cannot identify a single reflected object — no barrier verticals, no horizon line, no kerb. `clearcoatRoughness: 1` multiplied by `clearcoatRoughnessMap` gives a per-texel value that `livery.js` clamps to 0.05–0.7, and the comment at line 791 says ccRough was deliberately RAISED from 0.045 to 0.085+ to kill a 'laboratory mirror'. That was the wrong fix — the mirror looked wrong because the IBL had no sharp content, not because F1 paint is satin. F1 paint IS a laboratory mirror.

**Prescribed fix:** Take `ccRough` back to a 0.030 floor (`clamp(0.030 + g*0.34 + dust*0.26 + upper*0.115, 0.030, 0.55)`) and raise `paint.envMapIntensity` from 1.15 to ~1.45. Then give the reflection something to be: the PMREM is built from `sky.envMesh` alone, so it contains only a sky gradient and clouds — that is why a sharp coat looked empty. Have `lighting.refreshEnvironment()` render the probe with the trackside barrier/hoarding band and the ground plane included, so the flank picks up the horizon step and the advertising colours. Metallic flake is also invisible: `metalness: (team.metallic ?? 0.25) * 0.62` = 0.155 with a 0.16 clearcoat-normal scale produces no glint at 1600x900. Push clearcoatNormalScale to 0.34 and add a sparse high-frequency octave to `flakeNormalMap`.

## 3. [MAJOR] src/car/materials.js — tyre material / src/textures/procedural.js tyreProfileMap()

**Defect:** The tyre is one uniform matte doughnut. Tread crown and sidewall share a single roughness so there is no two-zone read; there is no scrubbed gloss on the crown, no graining, no rubber pickup, no dirt. The lettering is albedo-only with zero relief — real Pirelli sidewall text is raised glossy rubber on a matte carcass, which is what makes it catch a rim light. The shoulder radius is far too generous so the silhouette reads as a motorcycle tyre rather than an F1 slick's near-cylindrical tread with a tight transition. And the compound band is a thin painted pinstripe on the shoulder rather than a wide semi-gloss band on the sidewall proper.

**Prescribed fix:** In `tyreProfileMap`, split roughness by v: 0.92 across the sidewall (v < 0.30 and v > 0.70) and 0.58 across the tread crown (0.35 < v < 0.65), with a smooth transition. Write the lettering into the normal map as a +0.35 mm emboss and drop its local roughness to 0.35 so it reads as gloss-on-matte, and delete its albedo lift (real sidewall text is white paint OR raised black rubber, not both). Widen the compound band to 45 mm of sidewall height centred at v ≈ 0.18/0.82 and give it roughness 0.42. In the geometry, tighten the shoulder: the station at [0.3360, -0.916] should transition over ~35 mm, and add 4 mm of static sidewall bulge above the contact patch (TYRE_SQUASH_STATIC currently drops the hub but the torus still intersects the ground as a perfect circle — flatten the bottom 60 mm of the carcass profile).

## 4. [MAJOR] car/livery.js

**Defect:** The halo is a cream/butter-yellow smooth tube with zero carbon weave, zero clearcoat specular, no edge highlight and — across a 700 px span at 1.9x — no shading gradient at all: no terminator, no AO where it meets the chassis. It reads unmistakably as a foam pool noodle and it is the largest object in the cockpit frame. CONTRACT §5 describes a coloured *tip sleeve*; here the entire hoop is sleeved. There is also a 3 px hard yellow stroke running along the halo silhouette and along the airbox ridge, which is a UV-seam bleed, not a design element.

**Prescribed fix:** Paint the halo body as satin carbon — `carbonMatte` bucket with proper `loftUV(g, sections, tileU, tileV)` per the WEAVE table so tows land at 5 mm — and restrict the team colour to the forward ~25% tip sleeve only, with a clearcoat lobe on the sleeve so it catches a rim highlight. Inset the livery UV rect by 2-3 texels (or clamp the sampler) to kill the seam bleed.

## 5. [MAJOR] car/materials.js

**Defect:** Bodywork has no clearcoat read and carbon is at roughly 6-8x scale. The red airbox/engine cover shows a fine crazed 1-2 mm wrinkle over the whole panel and reads as matte vinyl or leather — no sky reflection, no specular highlight roll-off, where real F1 bodywork is mirror gloss. Meanwhile the cockpit surround and the diffuser strakes show a chunky basket weave at roughly 2.5-3 cm per tow pair WITH cream-coloured highlights on the tows, which reads as woven raffia; a 2x2 twill at 5 mm tows should be low-contrast dark-grey-on-black with an anisotropic sheen, nearly invisible at that distance.

**Prescribed fix:** Raise `paint.clearcoat` to 1.0 with `clearcoatRoughness ≈ 0.04` and `envMapIntensity ≈ 1.3`, and cut the body normal-map `normalScale` ~4x to kill the orange peel. For the weave, audit the affected buckets against the `WEAVE` table — the cockpit surround and diffuser strakes are shipping raw loft/extrude UVs, the exact failure CONTRACT §5 warns about; route them through `matteUV`/`loftUV` so one UV unit spans `repeat * 0.25 m`, and drop the weave albedo's highlight tows from cream to ~#2a2c30.

## 6. [MINOR] src/car/materials.js — carbonWeaveMaps() albedo contrast

**Defect:** Carbon weave is albedo-dominant rather than specular-dominant. The tow pitch is correct (TOW_TILE 0.115 with 50 tows gives a 9.2 mm twill rib — that maths checks out and the comment is right), but albedo `l` ranges 0.026 to ~0.074, a 2.8:1 ratio, which after sRGB encoding reads as a strong high-contrast checkerboard visible even in shadow — see the wheel cover face, where the weave is fully legible on the shaded side. Real carbon under clearcoat is a near-uniform graphite whose weave only appears where the specular grazes it.

**Prescribed fix:** Compress the albedo range to ~1.5:1 (`l = 0.030 + bulge*0.012*dip + fil*0.006 + grain*0.003`) and move the lost read into the specular: raise `anisotropy` from 0.85/0.55 to 0.95/0.75 and widen the roughness split between crown and interstice in the ormMap G channel (currently 0.30 + edge*0.30; make it 0.22 + edge*0.42). The weave should vanish in shade and blaze in the highlight.

## 7. [MINOR] src/car/livery.js — haloProfile()

**Defect:** The halo cross-section is too shallow and the coloured tip sleeve is a constant-section noodle. `haloProfile` gives 34 mm across (2 x 0.017) and 60 mm deep (0.036 + 0.024) — the real hoop is ~30 mm wide but 90–100 mm deep, so ours reads as a flat blade rather than a deep teardrop, and head-on in `r2-car-front.png` it nearly disappears. The yellow tip (`haloProfile(16, 0.0028)`) is a fat constant-section banana with hard butt ends where it starts and stops.

**Prescribed fix:** Deepen the profile to `sa > 0 ? 0.058 : 0.036` (94 mm total) while keeping the 34 mm width, and increase the trailing-edge taper from 0.44 to 0.58 so the teardrop is more pronounced. For the tip sleeve, ramp `grow` from 0 at each end of the sub-range to 0.0028 in the middle so it fairs into the black section instead of butting against it.

## 8. [MINOR] src/car/livery.js — buildLiveryTexture() text rendering

**Defect:** Livery typography is soft and aliased. 'ORBIT DYNAMICS' and 'WORLD CHAMPIONSHIP' both show bitmap fringing and ragged edges at the crops above, the white blob behind the wordmark has a hard aliased boundary, and there is garbled text ('AENZO', 'MICH') where a decal is being clipped or mirrored. The 2048x1024 canvas is not enough resolution for the u range these wordmarks occupy, and there is no supersampling.

**Prescribed fix:** Either raise LIVERY_W/H to 4096x2048 for the player car only (memoised per team, so the cost is one bake), or render the text at 3x into an offscreen canvas and downsample. Fix the clipped decals by checking the `face: 'right'` 180° rotation path against the documented rule in §5 — a wordmark that reads as scrambled letters rather than reversed ones is usually a clip rectangle applied before the `scale(-1,-1)`.
