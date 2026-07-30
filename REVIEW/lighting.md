# Review findings — lighting

Files you own: `src/render/lighting.js`

2 findings (2 fatal). Fix EVERY fatal and major.

## 1. [FATAL] src/render/lighting.js

**Defect:** The shadow cascade frusta are not centred on the shadow focus. Probed in `grid`: focus is (335.7, 7.8, -21.3) but the four cascade targets are (247.9,15.9,-23.3), (292.8,12.5,-20.8), (393.7,4.9,-15.0), (706.2,-18.7,2.9) — distances of 88.3 m, 43.1 m, 58.4 m and 372.3 m from the pole car, against cascade radii of 17.8/42.2/107.7/326.6 m. Cascade 0 (17.8 m, the only one with usable texel density) is centred 88 m off-subject on empty tarmac behind the camera; cascade 3's centre is at y = -18.7, below the terrain. Same pattern in `tv` and `wide` (targets march away from focus and sink in y with each cascade). Net effect across all three shots: no contact shadows on any car, no shadow from the kerbs, barriers, fence posts, gantry, marshal huts or the pit-garage roof.

**Prescribed fix:** Set every cascade light's `target.position` to exactly the same focus point and derive `position = focus + sunDirection * distance` per cascade; the split radius belongs in `shadow.camera.left/right/top/bottom`, never in the centre. The current code is clearly adding a per-cascade forward offset along the camera's look vector (which is why y sinks as the offset grows) — delete that term, or if you want the frustum pushed ahead of the camera, project the offset onto the horizontal plane and clamp it so the subject stays inside `radius * 0.6` of the centre. Add a debug assert that `min_i |target_i - focus| < radius_i * 0.5`.

## 2. [FATAL] src/render/lighting.js

**Defect:** `shadow.normalBias = Math.max(0.02, texel * 1.35)` gives 14 cm of normal bias on cascade 2 (radius 107.7 m, 2048 map → 10.5 cm texel). A 14 cm normal offset peter-pans a tyre's contact shadow completely off its contact point, which is why the only shadows visible in the `grid` crop are detached soft smudges half a metre to the side of each car with clean, unshadowed tarmac under the wheels. Coupled with a 1..799 m depth range on that cascade, depth precision is also being thrown away.

**Prescribed fix:** Once the cascades are correctly centred, the near cascade at radius ~18 m gives a 1.7 cm texel and normalBias can drop to ~0.02–0.03. Cap normalBias at 0.05 regardless of cascade and lean on a slope-scaled depth bias plus a receiver-plane depth offset instead. Tighten `shadow.camera.near/far` to the actual cascade extent (`dist - radius` .. `dist + radius * 3`) rather than 1..4000 — you are currently spending 16-bit depth on 800 m to shadow an 18 m box.
