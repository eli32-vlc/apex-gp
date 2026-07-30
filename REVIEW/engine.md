# Review findings — engine

Files you own: `src/core/engine.js`

1 findings (0 fatal). Fix EVERY fatal and major.

## 1. [MAJOR] src/core/engine.js

**Defect:** The world is 7× over its draw-call budget and 4.7× over its triangle budget while still reading as empty: probed at 1600×900 in `grid`, drawCalls 3128 against a documented ≤450 and triangles 11.79 M against ≤2.5 M, with 1068 meshes of which 395 cast shadows. That budget is being spent on things the frame does not show, which is why there is no headroom left for the crowd, the seating tiers, the garage interiors and the run-off that the frame actually needs.

**Prescribed fix:** Profile where the 3128 calls go — 1068 meshes at 20 cars ≈ 260 calls means ~2800 calls are environment, so something trackside is not instanced or is being split per chunk far too finely. Merge the per-chunk barrier/hoarding/fence splits into a smaller number of chunks (or one InstancedMesh per element type with per-instance transforms), cull the 395 shadow casters down to those inside the cascade volumes, and drop far woodland and skyline to a single merged mesh each. Reclaiming even half of that budget pays for every density fix above.
