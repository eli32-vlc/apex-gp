# Review findings — fx

Files you own: `src/fx/particles.js`

1 findings (0 fatal). Fix EVERY fatal and major.

## 1. [MINOR] fx/particles.js

**Defect:** The spark shower in the hud frame is continuous, mid-car and un-bloomed. Sparks stream in a steady fountain from what looks like the diffuser centre rather than the plank/skid-block edges, on a flat straight at constant speed where there is no compression to strike the floor; each spark is a hard-edged orange dash with no bloom halo and no ground bounce. Real F1 sparks are intermittent bursts over crests, kerbs and braking compressions.

**Prescribed fix:** Gate `emitSparks` on vertical suspension velocity / ride-height crossing a threshold rather than on speed, so it fires in bursts. Move the emit origin to the two skid-block stations at the plank edges. Raise the spark sprite's emissive above the bloom threshold (linear >1.25 per CONTRACT §5) so each streak carries a halo, and enable the floor bounce that `emitSparks({ floor })` already supports.
