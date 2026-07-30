# Review findings — hud

Files you own: `src/hud/hud.js`, `src/game/race.js`

10 findings (1 fatal). Fix EVERY fatal and major.

## 1. [FATAL] hud/hud.js

**Defect:** The TELEMETRY box is an empty placeholder shipped as UI. A ~250x120 px green-outlined rectangle labelled TELEMETRY with a horizontal mid-rule and nothing drawn inside it, plus a two-bar `T`/`B` legend beside it where T is fully lit and B is empty. It occupies prime bottom-centre real estate immediately left of the speed readout and draws no trace at all. This is the most obvious piece of programmer art in the frame.

**Prescribed fix:** Either draw the thing — a 2 s rolling throttle/brake trace on a ring buffer, throttle as green fill and brake as a red line, ~60 samples — or delete the box entirely and keep only the two vertical T/B bars, tightened to 10 px wide and moved flush against the speed cluster's left chamfer.

## 2. [MAJOR] hud/hud.js

**Defect:** The HUD is a telemetry debug overlay, not a broadcast package. Eleven discrete panels covering ~30% of a 1600x900 frame (F1 24 default is 12-14%): 20-row tower, top-centre banner, lap-time panel, delta panel, PERSONAL BEST card, SECTOR 1 PERSONAL BEST card, tyres/fuel panel, circuit map, POS pill, TELEMETRY box, speed/gear/DRS/ERS cluster. The redundancy is worse than the count: `1:33.210` appears as LAST in the lap panel AND as the PERSONAL BEST card; `28.237` appears in the sector strip AND the SECTOR 1 card; sector state appears in the lap panel strip, the map footer and both cards — four copies. Position/driver appears in the tower (highlighted red) AND the POS pill.

**Prescribed fix:** Cut to five persistent elements: tower (collapsed to 5 rows around the player, expandable), bottom-centre cluster, tyres/ERS, minimap, and one top-right lap/delta block. Delete the POS pill (the tower highlight already carries it) and both PERSONAL BEST cards — make them a single transient toast that animates in on the event and out after 3 s, which is what a broadcast package actually does.

## 3. [MAJOR] hud/hud.js

**Defect:** Five unrelated shape languages inside one design: filled circles (tower compound pills), a yellow ring (tyre-panel compound badge), a 12°-sheared parallelogram (DRS pill), 45° chamfered rectangles at ~14 px (lap panel) and ~18 px (delta panel), a bottom-left notch (PERSONAL BEST cards), and a fully-chamfered-four-corners pill (POS). Colour is equally undisciplined: cyan is used for the RPM segments, the gear box stroke, the ERS bar, all four tyre blocks, the fuel bar, the minimap racing line AND the delta value — so nothing is prioritised; and there are at least four distinct greens (DRS pill, banner flag tab, sector strip, PERSONAL BEST rule).

**Prescribed fix:** Pick ONE corner treatment (a single 10 px 45° chamfer on the leading corner) and one pill shape, and apply them everywhere. Reserve saturated cyan for exactly one thing — the live speed/gear group — and drop tyres, fuel and the minimap line to a desaturated slate. Collapse the greens to two tokens, `personalBest` and `sessionBest`, and add the missing purple: an F1 timing graphic with no purple/green distinction is not an F1 timing graphic.

## 4. [MAJOR] hud/hud.js

**Defect:** Text legibility failures at 1080p. The HUD rasterises at `deviceScaleFactor: 1` under capture, and the label tier is `size: 11-13` with `spacing: 1.7-4` — a 6-7 px x-height, soft-edged, over-tracked to the point that word gaps collapse (`L A P  T I M E` reads as one run). Worse, the tyre-corner labels FL/FR/RL/RR are ~11 px grey (`C.dim`) drawn ON the light-cyan tyre blocks: contrast well under 3:1, effectively invisible. And `15,450` RPM is styled as the loudest cyan numeral in the bottom cluster while its `RPM` label is 11 px grey — the least useful datum has the most visual weight.

**Prescribed fix:** Floor the label tier at 14 px with `spacing` no more than 1.0, and force integer device-pixel baselines (`Math.round(y * dpr * k) / (dpr * k)`) so stems land on pixel boundaries. Change the tyre labels to dark-on-cyan (~#0b1a22 at 90%) or move them outside the blocks. Demote the numeric RPM to 12 px at 45% white, or delete it — drivers read the LED strip, not a number.

## 5. [MAJOR] hud/hud.js

**Defect:** The RPM arc is unreadable as a shift indicator and floats outside its panel. Segments run grey → cyan → white → cyan → grey with NO amber/red shift zone, so there is no glanceable shift point; and the arc rises clear above the cluster panel's top edge with no backing plate, compositing straight onto tarmac from x≈490 to x≈1140. Each segment is a sheared quad following the curve, so the arc's outer edge is visibly faceted and stair-stepped rather than a smooth annulus.

**Prescribed fix:** Re-ramp the strip to the real thing: green 0-0.80, amber 0.80-0.92, red 0.92-0.98, then all segments flashing violet at the limiter. Draw it as a true annulus with `arc()` and a `lineWidth`, with segment gaps as radial cuts, so the outer edge is analytically smooth. Extend the panel background (or add a soft dark shelf) behind the full arc extent so it never sits on live scene pixels.

## 6. [MAJOR] hud/hud.js

**Defect:** Hard text-collision bug in the top-centre banner: the 1 px vertical separator before `DRY` is drawn at a fixed offset from the panel's right edge and passes straight through the `O` of `LAPS TO GO` (reads as `LAPS TO GD|`). The same banner is ~50% dead black between `RACE` and `22` — 380 px of nothing in the most prominent HUD position on screen.

**Prescribed fix:** Position the separator from the measured width of the preceding run (`_measure()`) plus a 12 px gutter, not from the panel edge. Shrink the banner to fit its content, or drop `RACE` (the tower header already says APEX GP) and make it a compact `LAP 3/24 · DRY` chip.

## 7. [MAJOR] game/race.js

**Defect:** The timing data reads as fabricated, which undoes the tower's otherwise broadcast-quality craft. All 19 intervals fall between +0.156 and +1.815, so the entire 20-car field is nose-to-tail inside ~8 s on lap 3 — impossible after a standing start and instantly recognisable as procedurally generated. Separately the banner says `22 LAPS TO GO` while the tower says `LAP 3/24`: 24-3 = 21, an off-by-one. And the sector strip renders literal `--.---` for S2/S3 even though a completed `LAST 1:33.210` exists, so the previous lap's sectors are being discarded rather than shown greyed.

**Prescribed fix:** In `seedReferenceTimes()` / `seedGrid()`, spread the field with a per-position pace deficit of ~0.12-0.35 s/lap accumulated over elapsed laps plus small noise, so lap-3 intervals run ~0.4 s at the front to ~1.8 s mid-pack with a couple of 3-5 s gaps. Fix the banner to `totalLaps - lap + 1` (or `- lap`) consistently with the tower. Carry the previous lap's sector times forward and render them at 45% white until the current lap overwrites each one.

## 8. [MAJOR] hud/hud.js

**Defect:** The tyre widget conveys no information. All four corners are the same light cyan showing 70/71/74 °C — cyan correctly means cold, but an F1 tyre's window is 90-110 °C, so on lap 3 at 343 km/h the widget is either reporting a physics bug or a unit-scale bug, and either way all four blocks are identical so there is nothing to read. The three faint vertical bands inside each block (an inner/mid/outer attempt) are all the same colour and read as compression artefacts. Meanwhile the wear bars flanking each tyre are pure #22e05a, the most saturated element in the entire HUD, giving tyre wear on lap 3 top visual priority — and they sit outside the blocks (left of the left tyres, right of the right tyres) so the pairing is ambiguous.

**Prescribed fix:** First verify `telemetry.tyreTemp[]` scale against `physics/vehicle.js` — if it is genuinely 70 °C on lap 3 that is a physics defect, not a HUD one. Then make the widget carry data: colour each of the three bands independently from its own band temperature, and mark the operating window with a 1 px white bracket on the ramp so blue/green/red mean something. Desaturate the wear bars to slate, only going amber/red below 40%/20%, and move them inside each block as a bottom-edge fill.

## 9. [MAJOR] hud/hud.js

**Defect:** The minimap is blurry UI with no de-clutter rule. The circuit outline is a ~3 px white stroke with a ~4 px shadow glow, so the whole trace reads as out of focus — the exact failure mode that is fatal for a UI layer. All 20 car dots are stacked into a 130 px arc as an unreadable bead necklace with the player's dot buried inside it, the DRS-zone cyan overlay is hidden underneath the dot pile precisely where it matters, sector dividers are arbitrarily-rotated white ticks that look like scratches on the panel, and the start/finish chequer is a ~10x8 px aliased grey smudge. The `CIRCUIT MAP` title burns 130 px of the panel's top edge on a label nobody needs.

**Prescribed fix:** Drop the shadow blur entirely, stroke the trace at exactly 2 device px with `lineJoin: 'round'`, and snap it to the pixel grid. Draw the player dot last at 1.6x radius with a 2 px white ring; when two rival dots come within 1.5 radii, offset them perpendicular to the tangent so the train fans out. Draw DRS zones as a wider stroke UNDER the trace so dots never occlude them, orient sector ticks perpendicular to the local tangent, replace the chequer with a single 2 px white bar, and delete the title and the S1/S2/S3 footer (the lap panel already owns sectors).

## 10. [MAJOR] hud/hud.js

**Defect:** No shared grid. The right-hand stack uses two different right margins (the two PERSONAL BEST cards sit ~12 px further left than the TYRES panel below them) with a 60 px arbitrary void between them; the top-right lap and delta panels are the same width and 12 px apart, so they read as one broken panel rather than two; the POS pill sits 30 px left of the bottom cluster, bottom-aligned but not top-aligned, so the gutter reads as a mistake; and the lap-time panel is ~30% empty, with a 45 px dead band between `0:43.831` and `LAST`.

**Prescribed fix:** Define an 8 px base unit and one safe-area inset (24 px) in a single `LAYOUT` const, and derive every panel x/y/w from it. Snap all inter-panel gaps to 8 px (same group) or 24 px (group separation), nothing in between. Tighten the lap panel to its content height.
