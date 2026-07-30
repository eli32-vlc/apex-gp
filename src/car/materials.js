/**
 * APEX GP — car material library.
 *
 * One `CarMaterials` bundle per car. The expensive maps are baked once and
 * shared through the asset registry; only colour and a couple of scalars differ
 * between teams, so twenty cars cost twenty small material objects.
 *
 * The goal is to never read as plastic. Every surface here has a real physical
 * story:
 *
 *   paint      pigment + metallic flake under a separate clearcoat lobe, with a
 *              per-texel clearcoat map so swirl marks, fingerprints and dust
 *              break up the reflection. Uniform roughness is the enemy.
 *   carbon     genuine 2x2 twill: 5 mm tows, a bulged cross-section, filament
 *              striations, and an ANISOTROPY MAP whose direction rotates 90 deg
 *              per tow so the specular streaks follow the weave the way real
 *              pre-preg does. Resin clearcoat on top.
 *   metals     anodised aluminium, brushed titanium (anisotropic), and an
 *              Inconel exhaust whose heat tint comes from a real thin-film
 *              iridescence layer rather than a painted-on gradient.
 *   glass      tinted visor / camera lens with iridescence and a clearcoat.
 *   rubber     matte carcass, very low env response, sheen at grazing angles.
 *
 * BODY UV CONVENTION (shared with car/chassis.js and car/livery.js):
 *   u = 0 at the nose tip -> 1 at the rear crash structure (longitudinal)
 *   v = 0 right flank, 0.25 top, 0.50 left flank, 0.75 floor.
 */

import * as THREE from 'three';
import { assets } from '../core/assets.js';
import { brushedMetal, rubber, mapsToMaterial, cloneMaps, setRepeat } from '../textures/procedural.js';
import { fbm, makeRng, clamp, lerp, smoothstep } from '../core/rng.js';
import { bodySurfaceMaps, buildTeamDecals } from './livery.js';

// ---------------------------------------------------------------------------
// Bakes
// ---------------------------------------------------------------------------

function dataTex(bytes, size, colorSpace) {
  const t = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = colorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 16;
  t.needsUpdate = true;
  return t;
}

function normalFromHeight(h, size, strength) {
  const px = new Uint8Array(size * size * 4);
  const at = (x, y) => h[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1))
               - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1))
               - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      let nx = -dx * strength, ny = -dy * strength, nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const i = (y * size + x) * 4;
      px[i] = (nx * inv * 0.5 + 0.5) * 255;
      px[i + 1] = (ny * inv * 0.5 + 0.5) * 255;
      px[i + 2] = (nz * inv * 0.5 + 0.5) * 255;
      px[i + 3] = 255;
    }
  }
  return px;
}

/**
 * 2x2 twill carbon fibre with a matching anisotropy map.
 *
 * TOWS is the number of tow crossings per tile. At `worldSize` 0.25 m and 50
 * tows the pitch is 5 mm, which is what a real pre-preg 3k twill measures — get
 * this wrong and the weave reads as a knitted jumper or as flat grey.
 *
 * @returns {{map, normalMap, ormMap, anisotropyMap, worldSize}}
 */
function carbonWeaveMaps() {
  return assets.get('mat:carbonWeave', () => {
    const SIZE = 1024;
    const TOWS = 50;
    const albedo = new Uint8Array(SIZE * SIZE * 4);
    const orm = new Uint8Array(SIZE * SIZE * 4);
    const aniso = new Uint8Array(SIZE * SIZE * 4);
    const height = new Float32Array(SIZE * SIZE);

    for (let y = 0; y < SIZE; y++) {
      const v = (y + 0.5) / SIZE;
      for (let x = 0; x < SIZE; x++) {
        const u = (x + 0.5) / SIZE;
        const su = u * TOWS, sv = v * TOWS;
        const cu = Math.floor(su), cv = Math.floor(sv);
        const fu = su - cu, fv = sv - cv;

        // 2/2 twill: the warp floats over two picks, then under two, and the
        // float start shifts by one each column — that is what makes the
        // diagonal rib.
        const warpOver = (((cv - cu) % 4) + 4) % 4 < 2;
        const across = warpOver ? fu : fv;   // across the visible tow
        const along = warpOver ? fv : fu;    // along the visible tow

        // Cross-section of a flattened tow: a broad bulge that pinches at the
        // edges where it dives under its neighbour.
        const bulge = Math.pow(Math.sin(Math.PI * clamp(across, 0, 1)), 0.65);
        // The float dips slightly at both ends as it crosses under.
        const floatPhase = warpOver ? (((cv - cu) % 4) + 4) % 4 : (((cu - cv) % 4) + 4) % 4;
        const dip = 1 - 0.16 * Math.abs((floatPhase + along) / 2 - 0.5) * 2;

        // Filaments: fine striations running ALONG the tow.
        const fil = fbm(warpOver ? u * 1.0 : v * 1.0, warpOver ? v * 0.04 : u * 0.04,
          { freq: 380, octaves: 2, seed: 17 });
        const grain = fbm(u, v, { freq: 9, octaves: 3, seed: 53 });

        // ALBEDO: near-uniform graphite. This used to run 0.026 to ~0.074 — a
        // 2.8:1 ratio, which after sRGB encoding is a strong checkerboard that
        // stays fully legible in shadow, and it turned the tow crowns cream. Real
        // carbon under clearcoat is one flat dark grey whose weave only appears
        // where the specular grazes it, so the range is compressed to ~1.6:1 and
        // the read is moved into the specular below (anisotropy + a wider crown /
        // interstice roughness split). The weave should VANISH in shade and BLAZE
        // in the highlight.
        const l = 0.030 + bulge * 0.012 * dip + fil * 0.006 + grain * 0.003;
        const i = (y * SIZE + x) * 4;
        albedo[i] = clamp(l * 0.96, 0, 1) * 255;
        albedo[i + 1] = clamp(l * 1.00, 0, 1) * 255;
        albedo[i + 2] = clamp(l * 1.14, 0, 1) * 255;
        albedo[i + 3] = 255;

        height[y * SIZE + x] = bulge * dip * 0.86 + fil * 0.06;

        // Resin pools in the interstices, so the weave valleys are both darker
        // and glossier than the crowns. That split was 0.30 + edge*0.30; widened
        // to 0.26 + edge*0.36 (0.26..0.62 instead of 0.30..0.60) so the contrast
        // the albedo just gave up comes back as a SPECULAR one — the only place a
        // viewer should ever find carbon weave.
        //
        // The review asked for 0.22 + edge*0.42. Measured on `beauty`, that crown
        // roughness of 0.22 is too sharp for the geometry it lands on: the floor
        // edge and front-wing footplates present 5 mm tows at a grazing angle and
        // well under a pixel each, and a lobe that tight turns golden-hour sun into
        // a shimmering tan basketwork — an undersampled specular, not a weave.
        // 0.26 keeps the shade/highlight swing and stops the aliasing.
        const edge = 1 - bulge;
        orm[i] = clamp(0.42 + bulge * 0.58, 0, 1) * 255;
        orm[i + 1] = clamp(0.26 + edge * 0.36 - fil * 0.06 + grain * 0.05, 0.12, 0.85) * 255;
        orm[i + 2] = clamp(0.10 + bulge * 0.16, 0, 1) * 255;
        orm[i + 3] = 255;

        // Anisotropy direction, in tangent/bitangent space. Warp tows run along
        // v, weft tows along u; the strength falls off at the tow edges — the
        // floor of 0.38 (was 0.35) lifts the interstices just enough to keep the
        // twill's diagonal reading once the albedo no longer carries it.
        aniso[i] = (warpOver ? 0.5 : 1.0) * 255;
        aniso[i + 1] = (warpOver ? 1.0 : 0.5) * 255;
        aniso[i + 2] = clamp(0.38 + bulge * 0.60, 0, 1) * 255;
        aniso[i + 3] = 255;
      }
    }

    return {
      map: dataTex(albedo, SIZE, THREE.SRGBColorSpace),
      normalMap: normalTex(normalFromHeight(height, SIZE, 2.2), SIZE),
      ormMap: dataTex(orm, SIZE, THREE.NoColorSpace),
      anisotropyMap: dataTex(aniso, SIZE, THREE.NoColorSpace),
      worldSize: 0.25,
    };
  });
}

function normalTex(bytes, size) { return dataTex(bytes, size, THREE.NoColorSpace); }

/**
 * CLEARCOAT normal for painted panels — orange peel and metallic flake.
 *
 * This map is the correct home for every sub-millimetre feature on a painted
 * surface, and the reason is worth stating: it is wired ONLY to
 * `clearcoatNormalMap`, so it perturbs the coat's specular lobe and nothing else.
 * Diffuse shading, AO and the base layer never see it. Put the same detail in a
 * base `normalMap` and it terminator-shades the whole panel, which is how a car
 * ends up looking like hammered metal (see `livery.paintRelief`).
 *
 * SCALE. The map covers a 60 mm patch of body (repeat 90 x 32 against a 5.45 m x
 * ~1.9 m unwrap), which is what buys the sub-mm detail. The old version tiled a
 * 0.30 m patch and asked for freq 150 out of a 256 px texture — 1.7 px per cycle,
 * i.e. straight past Nyquist, so the finest "flake" octave was pure aliasing that
 * mip-filtering then averaged to flat grey. 512 px over 60 mm gives freq 34 a
 * comfortable 15 px/cycle and the sparse flake domes 3 texels each.
 *
 * Three physical layers, three different length scales:
 *   orange peel  ~10 mm undulation from the spray gun's droplet pattern
 *   coat texture ~1.8 mm, the sanded-and-polished micro-relief
 *   flake        sparse ~0.4 mm aluminium platelets, a few degrees off normal.
 *                Density and TILT make a flake glint, not amplitude — one flake
 *                per ~110 texels is what reads as sparkle rather than as noise.
 */
function flakeNormalMap() {
  return assets.get('mat:flakeNormal', () => {
    const SIZE = 512;
    const h = new Float32Array(SIZE * SIZE);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const u = x / SIZE, v = y / SIZE;
        h[y * SIZE + x] = fbm(u, v, { freq: 6, octaves: 2, seed: 211 }) * 0.62
                        + fbm(u, v, { freq: 34, octaves: 2, seed: 907 }) * 0.30;
      }
    }

    const rng = makeRng('mat:flake');
    const wrap = (a) => ((a % SIZE) + SIZE) % SIZE;
    const flakes = Math.round((SIZE * SIZE) / 110);
    for (let k = 0; k < flakes; k++) {
      const cx = Math.floor(rng() * SIZE), cy = Math.floor(rng() * SIZE);
      const a = (0.55 + rng() * 0.45) * 0.5;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          h[wrap(cy + dy) * SIZE + wrap(cx + dx)] += a * (dx || dy ? 0.40 : 1);
        }
      }
    }

    const t = normalTex(normalFromHeight(h, SIZE, 0.14), SIZE);
    t.repeat.set(90, 32);          // body UV: 5.45 m x ~1.9 m -> a ~60 mm tile
    return t;
  });
}

/**
 * The flake map at a different tiling.
 *
 * Necessary because the map is now scaled for BODY UV (repeat 90 x 32 over a
 * 5.45 m x 1.9 m unwrap = a 60 mm tile), and the carbon buckets are unwrapped in
 * METRES by `chassis.metricUV`/`loftUV` — one UV unit there is ~0.4 m, so reusing
 * the body repeat would ask for a 4 mm tile and drive every flake octave below a
 * pixel. Mip selection would then quietly average it back to flat and the coat
 * would lose its micro-normal altogether. A clone re-uses the same GPU upload, so
 * this costs a texture object and nothing else.
 */
function flakeTiled(key, rx, ry) {
  return assets.get(`mat:flakeNormal:${key}`, () => {
    const t = flakeNormalMap().clone();
    t.repeat.set(rx, ry);
    t.needsUpdate = true;
    return t;
  });
}

/** Shared metal maps, each with its own tiling. */
function metalMaps(key, opts, repeat) {
  return assets.get(`mat:metal:${key}`, () => {
    const m = cloneMaps(brushedMetal({ ...opts, key: `mat:metalSrc:${key}` }));
    setRepeat(m, repeat[0], repeat[1]);
    return m;
  });
}

/**
 * Anisotropy map for brushed metal: one constant direction (the brush runs
 * along u) at full strength.
 */
function brushDirectionMap() {
  return assets.get('mat:brushDir', () => {
    const SIZE = 8;
    const px = new Uint8Array(SIZE * SIZE * 4);
    for (let i = 0; i < SIZE * SIZE; i++) {
      px[i * 4] = 255; px[i * 4 + 1] = 128; px[i * 4 + 2] = 255; px[i * 4 + 3] = 255;
    }
    const t = dataTex(px, SIZE, THREE.NoColorSpace);
    t.generateMipmaps = false;
    t.minFilter = THREE.LinearFilter;
    return t;
  });
}

// ---------------------------------------------------------------------------

/**
 * Dry-track env gain for painted bodywork. Named because `setWetness` has to
 * interpolate away from it and a stale literal there silently un-does the fix.
 */
const PAINT_ENV = 1.45;

/**
 * @param {object} team          entry from car/livery.js TEAMS
 * @param {THREE.Texture} liveryMap  body albedo in body-UV space
 */
export function createCarMaterials(team, liveryMap) {
  const weave = carbonWeaveMaps();
  const body = bodySurfaceMaps();
  const flake = flakeNormalMap();               // body UV, ~60 mm tile
  const flakeMetric = flakeTiled('metric', 8, 8);  // metric UV, ~50 mm tile

  // --- carbon fibre --------------------------------------------------------
  // Two tilings: the wing bucket is unwrapped chordwise/spanwise, the floor and
  // aero furniture are unwrapped in world metres. Both land on ~5 mm tows.
  const carbonTiling = (key, rx, ry) => assets.get(`mat:weaveTiled:${key}`, () => {
    const t = {
      map: weave.map.clone(), normalMap: weave.normalMap.clone(),
      ormMap: weave.ormMap.clone(), anisotropyMap: weave.anisotropyMap.clone(),
    };
    for (const tex of Object.values(t)) { tex.repeat.set(rx, ry); tex.needsUpdate = true; }
    return t;
  });

  const wingWeave = carbonTiling('wing', 4, 8);
  const floorWeave = carbonTiling('floor', 3.4, 3.4);

  const makeCarbon = (maps, gloss) => new THREE.MeshPhysicalMaterial({
    map: maps.map,
    normalMap: maps.normalMap,
    normalScale: new THREE.Vector2(1.15, 1.15),
    aoMap: maps.ormMap,
    roughnessMap: maps.ormMap,
    metalnessMap: maps.ormMap,
    roughness: 1,
    metalness: 1,
    color: 0xffffff,
    // Raised from 0.85/0.55: the albedo is now near-uniform, so the anisotropic
    // streak along the tows is what has to carry the weave. Matte stops at 0.65
    // rather than the reviewed 0.75 — see the roughness note in carbonWeaveMaps.
    anisotropy: gloss ? 0.95 : 0.65,
    anisotropyMap: maps.anisotropyMap,
    clearcoat: gloss ? 1.0 : 0.35,
    clearcoatRoughness: gloss ? 0.055 : 0.32,
    clearcoatNormalMap: flakeMetric,
    clearcoatNormalScale: new THREE.Vector2(0.10, 0.10),
    envMapIntensity: gloss ? 1.5 : 1.0,
    specularIntensity: 1.0,
  });

  const carbon = makeCarbon(wingWeave, true);
  const carbonMatte = makeCarbon(floorWeave, false);
  carbonMatte.color = new THREE.Color(0xdad8d6);

  // --- painted bodywork ----------------------------------------------------
  //
  // The livery map supplies all colour, so the base stays white.
  //
  // F1 PAINT IS A LABORATORY MIRROR. It is wet-sanded and machine-polished
  // between sessions and it reflects the barriers. `livery.js` now floors the
  // per-texel clearcoat roughness at 0.030 instead of 0.085 and lets swirl marks,
  // hand smears and dust own the falloff, so this side of the seam has to hold up
  // its half of the deal:
  //
  //   envMapIntensity 1.45  a sharp coat that reflects a dim probe reads as an
  //                         empty grey sheet. This is the gain that turns the
  //                         horizon step and the sun into an identifiable image.
  //   clearcoatNormalScale 0.34  was 0.16, and with metalness only 0.17 that put
  //                         the flake below the visible threshold at 1600x900.
  //                         0.34 against the rebuilt `flakeNormalMap` (sparse
  //                         0.4 mm platelets) is what makes metallic red sparkle
  //                         when the sun tracks across it.
  //   normalScale 0.65      UNCHANGED, deliberately. The review also suggested
  //                         cutting this 4x to kill the orange peel, but that
  //                         normal map carries the panel lines, gills, shutlines
  //                         and fasteners at strength 3.4 — the good part — and
  //                         4x would erase them along with the fault. The fault
  //                         was the waviness TERM inside `paintRelief`, and it is
  //                         fixed there at source.
  //
  // KNOWN GAP, NOT MINE TO CLOSE: `render/lighting.js` builds the PMREM from
  // `sky.envMesh` alone, so the probe contains a sky gradient, clouds and the sun
  // and nothing else. A mirror coat therefore has a real horizon line and a real
  // sun to show, but no barrier verticals and no advertising colour. Adding the
  // trackside band and ground plane to `Lighting.envScene` is a one-line change
  // in a file I do not own; it would make this paint noticeably better.
  const paint = new THREE.MeshPhysicalMaterial({
    map: liveryMap ?? null,
    color: liveryMap ? 0xffffff : new THREE.Color(team.primary),
    normalMap: body.normalMap,
    normalScale: new THREE.Vector2(0.65, 0.65),
    aoMap: body.ormMap,
    roughnessMap: body.ormMap,
    metalnessMap: body.ormMap,
    roughness: 1,
    metalness: (team.metallic ?? 0.25) * 0.70,
    clearcoat: 1,
    clearcoatMap: body.clearcoatMap,
    clearcoatRoughness: 1,
    clearcoatRoughnessMap: body.clearcoatMap,
    clearcoatNormalMap: flake,
    clearcoatNormalScale: new THREE.Vector2(0.34, 0.34),
    envMapIntensity: PAINT_ENV,
    specularIntensity: 1.0,
    sheen: 0.0,
  });

  const paintSecondary = paint.clone();
  paintSecondary.map = null;
  paintSecondary.normalMap = null;
  paintSecondary.color = new THREE.Color(team.secondary);
  paintSecondary.clearcoatMap = null;
  paintSecondary.clearcoatRoughnessMap = null;
  paintSecondary.clearcoatRoughness = 0.035;
  paintSecondary.roughnessMap = null;
  paintSecondary.aoMap = null;
  paintSecondary.metalnessMap = null;
  paintSecondary.roughness = 0.34;

  // Anodised accent — a coloured oxide over aluminium: metallic, slightly
  // rough, and it keeps its hue in reflection.
  const accent = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(team.accent),
    roughness: 0.24, metalness: 0.85,
    clearcoat: 0.6, clearcoatRoughness: 0.10,
    envMapIntensity: 1.5,
  });

  // --- metals --------------------------------------------------------------
  const alu = metalMaps('alu', { roughBase: 0.26, anisotropy: 1.0 }, [3, 3]);
  const tita = metalMaps('titanium', { roughBase: 0.34, anisotropy: 1.4 }, [5, 1.4]);
  const brushDir = brushDirectionMap();

  const metal = new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(alu),
    color: 0xc4c8ce,
    roughness: 0.95, metalness: 1,
    anisotropy: 0.45, anisotropyMap: brushDir,
    envMapIntensity: 1.6,
  });

  const darkMetal = metal.clone();
  darkMetal.color = new THREE.Color(0x3d4046);
  darkMetal.roughness = 1.05;
  darkMetal.envMapIntensity = 1.2;

  const titanium = new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(tita),
    color: 0x9a9188,
    roughness: 0.9, metalness: 1,
    anisotropy: 0.8, anisotropyMap: brushDir,
    envMapIntensity: 1.7,
  });

  // Inconel tailpipe. The blue/straw heat tint is a real thin film, so let the
  // iridescence layer produce it — it then shifts correctly with view angle.
  const exhaust = new THREE.MeshPhysicalMaterial({
    color: 0x4a443f,
    roughness: 0.36, metalness: 1,
    iridescence: 0.85, iridescenceIOR: 1.9,
    iridescenceThicknessRange: [180, 720],
    envMapIntensity: 1.5,
  });

  // --- rubber, glass, trim -------------------------------------------------
  const rubberMaps = assets.get('mat:tyreMaps', () => {
    const m = cloneMaps(rubber({ scuff: 0.35 }));
    setRepeat(m, 6, 2);
    return m;
  });

  const tyre = new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(rubberMaps),
    color: 0x17171a,
    roughness: 1, metalness: 0,
    sheen: 0.35,
    sheenRoughness: 0.9,
    sheenColor: new THREE.Color(0x30323a),
    envMapIntensity: 0.5,
  });

  // Visor / camera lens. Iridescence gives the anti-reflective coating its
  // characteristic magenta-to-green shift.
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x141c26,
    roughness: 0.05,
    metalness: 0.0,
    transparent: true,
    opacity: 0.55,
    iridescence: 0.55,
    iridescenceIOR: 1.35,
    iridescenceThicknessRange: [120, 460],
    envMapIntensity: 2.6,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // Nomex / suede cockpit lining — properly matte, no env response.
  const cockpitTrim = new THREE.MeshPhysicalMaterial({
    color: 0x101116, roughness: 0.94, metalness: 0.0,
    sheen: 0.5, sheenRoughness: 0.85, sheenColor: new THREE.Color(0x2a2c34),
    envMapIntensity: 0.35,
  });

  const brakeDisc = new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(metalMaps('brake', { roughBase: 0.62, anisotropy: 0.4 }, [8, 8])),
    color: 0x2e2a26,
    roughness: 0.85, metalness: 0.25,
    emissive: new THREE.Color(0xff3300), emissiveIntensity: 0.0,
    envMapIntensity: 0.7,
  });

  const brakeDuct = new THREE.MeshPhysicalMaterial({
    map: floorWeave.map,
    normalMap: floorWeave.normalMap,
    normalScale: new THREE.Vector2(0.9, 0.9),
    aoMap: floorWeave.ormMap,
    roughnessMap: floorWeave.ormMap,
    roughness: 1, metalness: 0.08,
    // A brake duct is a CARBON fairing. `0xbfbdbb` is a 0.75-albedo dielectric —
    // white plastic — and it multiplied a carbon weave that is already pale in
    // its own right, so the ducts read as cream-coloured tubes poking out of
    // every wheel and were the last thing on the car that looked like a toy.
    // Keep a touch of grey so the weave and the AO still read.
    color: 0x2e2f31,
    clearcoat: 0.3, clearcoatRoughness: 0.4,
    envMapIntensity: 0.9,
  });

  const caliper = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(team.accent),
    roughness: 0.30, metalness: 0.9,
    clearcoat: 0.4, clearcoatRoughness: 0.2,
    envMapIntensity: 1.4,
  });

  const rainLight = new THREE.MeshStandardMaterial({
    color: 0x1a0303, emissive: new THREE.Color(0xff1100), emissiveIntensity: 0.0,
    roughness: 0.22, metalness: 0, envMapIntensity: 1.2,
  });

  const haloTip = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(team.accent),
    // The halo sleeve is PAINTED CARBON under a clearcoat, and from the cockpit
    // camera it fills the bottom third of the frame. At roughness 0.24 plus a
    // full clearcoat the base lobe was as sharp as the coat, so the hoop picked
    // up one broad specular band down its length and read as a glossy rubber
    // hose. Let the clearcoat own the sharp highlight; the paint under it is
    // matte, which is what makes it read as a painted structural part.
    roughness: 0.46, metalness: 0.22,
    clearcoat: 1, clearcoatRoughness: 0.06,
    clearcoatNormalMap: flakeMetric,
    clearcoatNormalScale: new THREE.Vector2(0.12, 0.12),
    envMapIntensity: 1.3,
  });

  const decal = new THREE.MeshStandardMaterial({
    color: 0xffffff, transparent: true, roughness: 0.28, metalness: 0.0,
    depthWrite: false, alphaTest: 0.02,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    envMapIntensity: 1.1,
  });

  const baseRough = { paint: 1, carbonCC: 0.055, tyre: 1 };

  return {
    carbon, carbonMatte, paint, paintSecondary, accent,
    metal, darkMetal, titanium, exhaust,
    tyre, glass, cockpitTrim,
    brakeDisc, brakeDuct, caliper, rainLight, haloTip, decal,

    /** Materials created lazily by `decorate()`; disposed with the bundle. */
    extra: [],

    /**
     * Per-car geometry that cannot live in the merged, shared chassis buckets:
     * rear-wing number panels and the coloured halo tip.
     * @param {{team:object, driver:object, seat:number}} entry
     * @returns {THREE.Group} car-local
     */
    decorate(entry) { return buildTeamDecals(entry, this); },

    /** Drives brake-disc incandescence. `t` is 0..1 of max temperature. */
    setBrakeHeat(t) {
      const k = Math.pow(Math.max(0, t), 2.2);
      brakeDisc.emissiveIntensity = k * 7.0;
      brakeDisc.emissive.setRGB(1.0, 0.10 + t * 0.34, 0.01 + t * 0.07, THREE.LinearSRGBColorSpace);
      // Hot discs also scale back: the surface oxidises to a matte grey.
      brakeDisc.roughness = lerp(0.85, 0.62, k);
    },

    setRainLight(on) { rainLight.emissiveIntensity = on ? 5.0 : 0.0; },

    /**
     * Wet-track look. Water fills the micro-roughness, so everything flattens
     * toward a mirror and the environment reflection strengthens.
     */
    setWetness(w) {
      const x = clamp(w, 0, 1);
      paint.clearcoatRoughness = lerp(1, 0.30, x);
      paint.roughness = lerp(baseRough.paint, 0.42, x);
      paint.envMapIntensity = lerp(PAINT_ENV, 1.90, x);
      carbon.clearcoatRoughness = lerp(baseRough.carbonCC, 0.02, x);
      carbon.envMapIntensity = lerp(1.5, 2.1, x);
      carbonMatte.clearcoat = lerp(0.35, 0.95, x);
      carbonMatte.clearcoatRoughness = lerp(0.32, 0.06, x);
      tyre.roughness = lerp(baseRough.tyre, 0.42, x);
      tyre.envMapIntensity = lerp(0.5, 2.0, x);
      metal.envMapIntensity = lerp(1.6, 2.0, x);
    },

    /** Grazing-angle rain-light halo used by weather.js. */
    setRainLightColour(hex) { rainLight.emissive.set(hex); },

    dispose() {
      for (const m of Object.values(this)) if (m && m.isMaterial) m.dispose();
      for (const m of this.extra) m.dispose();
      this.extra.length = 0;
    },
  };
}

// Kept for callers that want the raw weave (wheels, brake ducts, future parts).
export { carbonWeaveMaps, flakeNormalMap };

void smoothstep;
