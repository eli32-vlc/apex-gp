# Review findings — cameras

Files you own: `src/camera/cameras.js`

2 findings (2 fatal). Fix EVERY fatal and major.

## 1. [FATAL] camera/cameras.js

**Defect:** The chase camera crops the car off the bottom of the frame. `chase = { back: 5.05, height: 1.44, fov: 35 }` plus corner look-ahead puts the horizon at y=0.21 of frame height, i.e. the lens is pitched ~10° DOWN. In shots/r2-motion-chase.png the diffuser strakes are cut mid-height by the frame edge and neither rear tyre's contact patch nor the car's ground shadow is visible; simultaneously 45% of the frame is empty grey asphalt. Ground contact and the contact shadow are the two things that give a chase cam weight — F1 24 never loses them.

**Prescribed fix:** Raise the aim point and flatten the pitch: put the horizon at 0.40-0.45 of frame height so the rear wing sits just under it, and add a framing constraint that the lowest point of the car's bounding box projects no lower than 0.92 of frame height. Per CONTRACT §5 express it as a fraction of half-FOV, not metres. Concretely: lift `chaseFocus` ~0.35 m, cut the `lookAhead` pitch contribution, push `back` to ~5.8 and `height` to ~1.75 so the car occupies 30-34% of frame height instead of ~48%.

## 2. [FATAL] camera/cameras.js

**Defect:** There is no cockpit view. `MOUNTS.cockpitEye = (0, 0.975, -0.215)` is deliberately the broadcast halo cam, and the resulting frame has no steering wheel, no wheel LED strip or display, no gloved hands, no mirrors with glass, no visor edge and no chassis side walls — just a halo hoop and two front tyres. Shipping only the onboard cam and naming it `cockpit` is a missing feature, not a style choice; F1 24 ships both and its cockpit view is the one most reviewers screenshot.

**Prescribed fix:** Add a real `cockpit` mode at eye ~(0, 0.88, -0.10) rendering: the steering wheel rim with a shift-light strip and a small dash display (reuse the HUD canvas at low res as the wheel screen texture), driver forearms, both mirror housings with a cheap cubemap or a flat dark reflection, and the visor top edge cutting the top of frame. Rename the existing mount to `halo` (already in CAMERA_MODES) and repoint the `cockpit` capture shot at the new one.
