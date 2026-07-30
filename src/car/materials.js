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
        // Tint: epoxy over black filament is very slightly COOL, but 1.14 in blue
        // against 0.96 in red is a 19 % channel spread, and on a large flat panel
        // (front wing, endplates, floor edge) that silhouettes as navy plastic
        // rather than as carbon. 1.05 / 0.99 keeps the resin's cool cast at the
        // few-per-cent level a photograph shows.
        albedo[i] = clamp(l * 0.99, 0, 1) * 255;
        albedo[i + 1] = clamp(l * 1.00, 0, 1) * 255;
        albedo[i + 2] = clamp(l * 1.05, 0, 1) * 255;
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
// PER-MATERIAL ENVIRONMENT RESPONSE
// ---------------------------------------------------------------------------
//
// `material.envMapIntensity` IS DEAD CODE ON THIS CAR, and it has been all
// along. three r185, WebGLRenderer.setProgram:
//
//   if ( ( material.isMeshStandardMaterial || ... ) &&
//        material.envMap === null && scene.environment !== null ) {
//     m_uniforms.envMapIntensity.value = scene.environmentIntensity;
//   }
//
// Nothing on the car binds its own `envMap` — the IBL arrives through
// `scene.environment` — so every single `envMapIntensity` literal in this file
// was being overwritten with `scene.environmentIntensity` (1.0) before the draw.
// Measured live at `front`: setting `paint.envMapIntensity` to 0.0001, to 3, or
// to 60 produced pixel-identical frames; binding `paint.envMap =
// scene.environment` by hand and repeating the sweep changed the car
// dramatically. So the entire material hierarchy this file thought it was
// authoring — gloss carbon 1.5, titanium 1.7, visor 2.6, tyre 0.5, Nomex 0.35 —
// was flattened to a single 1.0, and `setWetness`'s env ramps did nothing at all.
//
// The fix has to live here rather than in `render/lighting.js` (not mine) and
// must not depend on a texture that does not exist at construction time (the
// PMREM is rebuilt periodically and the render target is replaced each time), so
// it is a shader patch: the two IBL accessors get a per-material `vec2` gain,
// `x` on the diffuse irradiance and `y` on the specular radiance. It is a
// UNIFORM, not a `#define`, so one extra program serves the whole car and
// `setWetness` can still ramp it every frame.
//
// SPLITTING DIFFUSE FROM SPECULAR IS THE POINT, not a convenience. The single
// worst thing in the paint was that a full-strength clearcoat mirror over the
// whole body erased the livery: on the `front` capture the nose — painted
// #0e1014, i.e. near black — rendered as a silver-pink smear, because a nose
// cone seen head-on presents almost nothing but grazing angles and Schlick then
// hands the coat most of the sky. Cutting the DIFFUSE term would have crushed
// the shadow side; cutting the SPECULAR term alone gives the paint its colour
// back and leaves the ambient fill intact.
const ENV_PARS = THREE.ShaderChunk.envmap_physical_pars_fragment
  .replace('return PI * envMapColor.rgb * envMapIntensity;',
    'return PI * envMapColor.rgb * envMapIntensity * apexEnvGain.x;')
  .replace('return envMapColor.rgb * envMapIntensity;',
    'return envMapColor.rgb * envMapIntensity * apexEnvGain.y;');

/**
 * Give `mat` a real, live environment response.
 *
 * @param {THREE.Material} mat
 * @param {number} diffuse   gain on `getIBLIrradiance` (ambient fill)
 * @param {number} specular  gain on `getIBLRadiance` (the reflection itself)
 * @returns {THREE.Material} `mat`, with `mat.userData.envGain` as the live handle
 *
 * NOTE ON CLONES. `Material.copy()` JSON round-trips `userData` and does not
 * copy own-property `onBeforeCompile`, so a clone silently loses the patch and
 * its `envGain` decays to a plain `{x, y}`. Every clone below is therefore run
 * through `envResponse` again.
 */
function envResponse(mat, diffuse, specular) {
  const gain = new THREE.Vector2(diffuse, specular);
  mat.userData.envGain = gain;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.apexEnvGain = { value: gain };
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <envmap_physical_pars_fragment>',
      `uniform vec2 apexEnvGain;\n${ENV_PARS}`,
    );
  };
  mat.customProgramCacheKey = () => 'apexEnvGain';
  // Other modules legitimately clone these (`wheels.js` derives the aero-cover
  // paint from `paintSecondary`, `livery.makeDecalPlane` clones `decal`), and a
  // bare clone would silently drop back to the renderer's 1.0 and stop matching
  // the part it was derived from. Re-patch on the way out, with a FRESH gain
  // vector so the clone can be retuned without dragging the original with it.
  mat.clone = function cloneWithEnv() {
    const c = Object.getPrototypeOf(this).clone.call(this);
    return envResponse(c, gain.x, gain.y);
  };
  return mat;
}

/**
 * Dry-track env response for painted bodywork: [ambient, reflection].
 *
 * Reflection 0.42, not 1.45. The review asked for 1.45 on the theory that a
 * sharp coat reflecting a dim probe reads as an empty grey sheet — but the probe
 * is not dim. The sky renders at ~0.62 linear and a clearcoat at 70-80 deg of
 * incidence hands back half of that, which is more than the diffuse red under
 * it. Swept live (env 0 / 1.0 / 1.45 with the map bound by hand) the nose goes
 * from a rich black-and-red F1 nose, to a pink smear, to white. 0.55 is where
 * the sky sheen sits on top of the colour instead of replacing it, and it is
 * also roughly what a light meter says: F0 = 0.04 gives ~0.13 reflectance at
 * 70 deg, not the ~0.5 an unattenuated Schlick term produces at the shading
 * normals a low-poly nose cone actually presents.
 *
 * SWEPT ON THE LIVE FRAME, not guessed: [0.98, 0.55] / [0.85, 0.55] / [0.72,
 * 0.55] / [0.85, 0.40] / [0.98, 0.40] at `front`, via the gain uniform. The pink
 * wash across the tub shoulders tracks the SPECULAR number and only the specular
 * number — 0.72 ambient still had it, 0.40 reflection did not — so the ambient
 * stays high enough to keep the shadow side of `wheel` off the floor and the
 * reflection takes the cut.
 */
const PAINT_ENV = [0.94, 0.42];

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
    specularIntensity: 1.0,
  });

  // Gloss carbon keeps a strong reflection because the parts left in this bucket
  // are edge-on to the sky (rear plane, beam wing, DRS flap, mirror pods). Matte
  // carbon goes BELOW unity: with the env gain silently pinned at 1.0 the front
  // wing, endplates and footplates were rendering at a mid-grey luminance of 82
  // with a saturation of 0.06 — flat plastic slabs. Autoclaved carbon under a
  // satin coat is darker than that and gets its read from the anisotropic streak,
  // not from ambient.
  const carbon = envResponse(makeCarbon(wingWeave, true), 1.0, 1.15);
  const carbonMatte = envResponse(makeCarbon(floorWeave, false), 0.92, 0.80);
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
  //   envGain [0.94, 0.42]  see PAINT_ENV. The ambient stays at unity so the
  //                         shadow side keeps its fill; the REFLECTION is halved,
  //                         because at unity the coat's grazing Schlick term was
  //                         out-radiating the pigment under it and the livery
  //                         simply vanished off the nose and the shoulders.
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
  const paint = envResponse(new THREE.MeshPhysicalMaterial({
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
    specularIntensity: 1.0,
    sheen: 0.0,
  }), PAINT_ENV[0], PAINT_ENV[1]);

  const paintSecondary = envResponse(paint.clone(), PAINT_ENV[0], PAINT_ENV[1]);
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
  const accent = envResponse(new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(team.accent),
    roughness: 0.24, metalness: 0.85,
    clearcoat: 0.6, clearcoatRoughness: 0.10,
  }), 1.0, 1.35);

  // --- metals --------------------------------------------------------------
  const alu = metalMaps('alu', { roughBase: 0.26, anisotropy: 1.0 }, [3, 3]);
  const tita = metalMaps('titanium', { roughBase: 0.34, anisotropy: 1.4 }, [5, 1.4]);
  const brushDir = brushDirectionMap();

  // Bare metal is a pure specular surface — for a metal the diffuse gain does
  // nothing, and the reflection gain is the whole material. These are the
  // numbers this file always intended; until `envResponse` they were all 1.0.
  const metal = envResponse(new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(alu),
    color: 0xc4c8ce,
    roughness: 0.95, metalness: 1,
    anisotropy: 0.45, anisotropyMap: brushDir,
  }), 1.0, 1.50);

  const darkMetal = envResponse(metal.clone(), 1.0, 1.15);
  darkMetal.color = new THREE.Color(0x3d4046);
  darkMetal.roughness = 1.05;

  const titanium = envResponse(new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(tita),
    color: 0x9a9188,
    roughness: 0.9, metalness: 1,
    anisotropy: 0.8, anisotropyMap: brushDir,
  }), 1.0, 1.55);

  // Inconel tailpipe. The blue/straw heat tint is a real thin film, so let the
  // iridescence layer produce it — it then shifts correctly with view angle.
  const exhaust = envResponse(new THREE.MeshPhysicalMaterial({
    color: 0x4a443f,
    roughness: 0.36, metalness: 1,
    iridescence: 0.85, iridescenceIOR: 1.9,
    iridescenceThicknessRange: [180, 720],
  }), 1.0, 1.35);

  // --- rubber, glass, trim -------------------------------------------------
  const rubberMaps = assets.get('mat:tyreMaps', () => {
    const m = cloneMaps(rubber({ scuff: 0.35 }));
    setRepeat(m, 6, 2);
    return m;
  });

  // NOTE: `car/wheels.js` bakes and owns the tyre the game actually renders
  // (its own profile maps, per-corner materials, squash/heat uniforms). This one
  // is kept for the bundle's contract and for anything that wants plain rubber.
  const tyre = envResponse(new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(rubberMaps),
    color: 0x17171a,
    roughness: 1, metalness: 0,
    sheen: 0.35,
    sheenRoughness: 0.9,
    sheenColor: new THREE.Color(0x30323a),
  }), 0.60, 0.45);

  // Visor / camera lens. Iridescence gives the anti-reflective coating its
  // characteristic magenta-to-green shift.
  const glass = envResponse(new THREE.MeshPhysicalMaterial({
    color: 0x141c26,
    roughness: 0.05,
    metalness: 0.0,
    transparent: true,
    opacity: 0.55,
    iridescence: 0.55,
    iridescenceIOR: 1.35,
    iridescenceThicknessRange: [120, 460],
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    depthWrite: false,
    side: THREE.DoubleSide,
  }), 1.0, 2.20);

  // Nomex / suede cockpit lining — properly matte, no env response.
  const cockpitTrim = envResponse(new THREE.MeshPhysicalMaterial({
    color: 0x101116, roughness: 0.94, metalness: 0.0,
    sheen: 0.5, sheenRoughness: 0.85, sheenColor: new THREE.Color(0x2a2c34),
  }), 0.55, 0.30);

  const brakeDisc = envResponse(new THREE.MeshPhysicalMaterial({
    ...mapsToMaterial(metalMaps('brake', { roughBase: 0.62, anisotropy: 0.4 }, [8, 8])),
    color: 0x2e2a26,
    roughness: 0.85, metalness: 0.25,
    emissive: new THREE.Color(0xff3300), emissiveIntensity: 0.0,
  }), 0.70, 0.70);

  const brakeDuct = envResponse(new THREE.MeshPhysicalMaterial({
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
  }), 0.85, 0.80);

  const caliper = envResponse(new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(team.accent),
    roughness: 0.30, metalness: 0.9,
    clearcoat: 0.4, clearcoatRoughness: 0.2,
  }), 1.0, 1.25);

  const rainLight = envResponse(new THREE.MeshStandardMaterial({
    color: 0x1a0303, emissive: new THREE.Color(0xff1100), emissiveIntensity: 0.0,
    roughness: 0.22, metalness: 0,
  }), 1.0, 1.10);

  // The sleeve's albedo is CLAMPED, and that is what stops it reading as a
  // butter-yellow pool noodle. A livery accent like #ffd400 is linear
  // (1.00, 0.66, 0.00): the red channel is at unity, i.e. a perfect reflector,
  // which no paint is. Head-on in the `front` capture the whole sleeve therefore
  // sat on the clip point with no terminator anywhere across it — a flat slab of
  // colour is what "no shading gradient at all" looks like. Real automotive
  // yellow tops out around 0.78 reflectance and carries a few per cent of
  // broadband binder, so the darker channels never sit at absolute zero either.
  // With both, the sun can actually draw a gradient down the tube.
  const tipCoat = new THREE.Color(team.accent);
  const tipMax = Math.max(tipCoat.r, tipCoat.g, tipCoat.b, 1e-4);
  tipCoat.multiplyScalar(0.78 / tipMax).addScalar(0.030);

  const haloTip = envResponse(new THREE.MeshPhysicalMaterial({
    color: tipCoat,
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
  }), 0.88, 0.85);

  const decal = envResponse(new THREE.MeshStandardMaterial({
    color: 0xffffff, transparent: true, roughness: 0.28, metalness: 0.0,
    depthWrite: false, alphaTest: 0.02,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  }), 1.0, 1.05);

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
     *
     * The reflection ramps go through `userData.envGain.y`, NOT through
     * `envMapIntensity` — see `envResponse`. Written to `envMapIntensity` (as
     * they were) they were discarded by the renderer every frame and a wet car
     * looked exactly like a dry one.
     */
    setWetness(w) {
      const x = clamp(w, 0, 1);
      paint.clearcoatRoughness = lerp(1, 0.30, x);
      paint.roughness = lerp(baseRough.paint, 0.42, x);
      paint.userData.envGain.set(PAINT_ENV[0], lerp(PAINT_ENV[1], 1.05, x));
      paintSecondary.userData.envGain.copy(paint.userData.envGain);
      carbon.clearcoatRoughness = lerp(baseRough.carbonCC, 0.02, x);
      carbon.userData.envGain.set(1.0, lerp(1.15, 1.85, x));
      carbonMatte.clearcoat = lerp(0.35, 0.95, x);
      carbonMatte.clearcoatRoughness = lerp(0.32, 0.06, x);
      carbonMatte.userData.envGain.set(0.92, lerp(0.80, 1.50, x));
      tyre.roughness = lerp(baseRough.tyre, 0.42, x);
      tyre.userData.envGain.set(0.60, lerp(0.45, 1.60, x));
      metal.userData.envGain.set(1.0, lerp(1.50, 1.90, x));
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
