# Review findings — sky

Files you own: `src/render/sky.js`

2 findings (1 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/render/sky.js

**Defect:** Every cloud in the `grid` frame is sliced into six to eight visible horizontal slabs with hard boundaries between them, and each silhouette edge is a blocky pixel staircase. That is the 36-step geometric march (×1.12) putting `ds` above the base-noise vertical wavelength inside the cumulus height profile, with no per-pixel ray-start jitter to break the banding. The clouds are also uniformly flat white with no sun-side rim, no darker flat base and no self-shadowing, so they read as cotton wool stickers rather than volumes.

**Prescribed fix:** Offset each ray's start by a blue-noise/Bayer value scaled by `ds` (`t += ds * hash(gl_FragCoord.xy)`) — this alone converts the slabs into dither noise that the temporal/SMAA pass absorbs. Then cap `ds` against the vertical noise wavelength inside the cloud slab specifically (clamp growth to ×1.04 while inside the layer, let it grow ×1.12 only in clear air), and add a 4–6 step secondary march toward the sun for self-shadowing so the base darkens and the sun-facing shoulder gets its silver lining. Also add a Beer–Powder term so the thin edges brighten.

## 2. [MINOR] src/render/sky.js

**Defect:** The cloud layer has no perspective hierarchy: every cloud is roughly the same apparent size at the same apparent altitude in a single band, none of them compress toward tiny elements near the horizon, and the layer simply stops above the skyline instead of receding into it. The zenith blue is also weak (~0.62, 0.75, 0.85) so a 10:24 summer sky reads as thin overcast.

**Prescribed fix:** Let the march run to a much lower grazing angle and keep the detail octaves alive further out (your Nyquist LOD at 60 km is cutting exactly the horizon detail that sells scale); add a second, thinner high cirrus layer at 8–9 km so there are two altitudes in frame. Deepen the zenith and warm the horizon band so there is a real gradient rather than a wash.
