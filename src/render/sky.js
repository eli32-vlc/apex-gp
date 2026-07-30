/**
 * APEX GP — physically based atmosphere, clouds and time of day.
 *
 * WHAT THIS IS
 *   A real single-scattering atmospheric model (Rayleigh + Mie + ozone,
 *   Bruneton/Hillaire coefficients) raymarched through a spherical shell, plus
 *   a raymarched cumulus layer lit through that same atmosphere. Not Preetham:
 *   Preetham has no ozone term, so it cannot produce the deep blue twilight
 *   band, and it goes black the moment the sun drops below the horizon.
 *
 *   The identical model is also implemented in JavaScript at the bottom of this
 *   file (`sampleSkyRadiance`). That is what feeds the key-light colour, the
 *   hemisphere fill, the aerial-perspective uniforms and the EV100 exposure —
 *   so the lighting is derived from the sky the camera actually sees rather
 *   than from a hand-tuned lookup.
 *
 * AERIAL PERSPECTIVE
 *   `installAerialPerspective()` (called once at module load) replaces three's
 *   fog chunks with a height-falloff, view-direction-dependent in-scattering
 *   model. Its uniforms are injected into `THREE.ShaderLib` as Float32Arrays,
 *   which `UniformsUtils.clone` copies BY REFERENCE — so every lit material in
 *   the scene shares one set of live uniforms and nothing else has to know.
 *
 * CONVENTIONS
 *   `sunDirection` is a UNIT vector pointing FROM the origin TOWARD the sun.
 *   +Y is up. Azimuth 0 = +Z ("north"), increasing toward +X ("east").
 *   Radiance is scene-referred linear and ABSOLUTE — the numbers this file
 *   emits are the numbers the exposure meter and the bloom threshold reason
 *   about, so they have to be internally consistent. Measured in `chase` at
 *   15:20: zenith 0.31, mid-sky 0.41, cloud base ~0.20, brightest sunlit cloud
 *   1.35 (a 3.3:1 cloud-to-sky ratio — a photograph shows about 3:1), sun disc
 *   ~20. Output is SOFT-clamped toward `uMaxRadiance` (x/(1+x/M)) rather than
 *   hard-clipped, so the disc keeps a gradient and the PMREM integrator never
 *   eats a spike, and the cloud source term has its OWN self-calibrating ceiling
 *   at `uCloudContrast` x the brightest sky probe.
 *
 * CLOUDS
 *   Weather map (two 20-60 km octaves -> local coverage and cloud type) ->
 *   coverage-thresholded base fbm -> cumulus height profile (hard flat base,
 *   widest low, eroded crown) -> billow + fine erosion. Every threshold is a
 *   LINEAR remap, never a smoothstep: a smoothstep flattens the noise gradient
 *   into a plateau with a narrow transition, which is precisely a cut-out edge.
 *   Lighting is a three-octave multiple-scattering series (successively dimmer,
 *   less attenuated, more isotropic) plus a height-dependent sky-view ambient
 *   and a ground bounce into the base — that asymmetry is the bright-top /
 *   dark-flat-base signature. The view march uses geometric step growth because
 *   a uniform march over a grazing ray put ds ABOVE the base-noise wavelength,
 *   and the detail octaves fade out past ~60 km as a Nyquist LOD.
 */

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Atmosphere constants (shared by the GLSL and JS implementations)
// ---------------------------------------------------------------------------
const R_GROUND = 6360e3;
const R_TOP = 6420e3;
const BETA_R = [5.802e-6, 13.558e-6, 33.1e-6];   // Rayleigh scattering, per metre
const BETA_M_S = 3.996e-6;                        // Mie scattering
const BETA_M_E = 4.44e-6;                         // Mie extinction (scatter + absorb)
const BETA_O = [0.650e-6, 1.881e-6, 0.085e-6];    // ozone absorption
const H_RAYLEIGH = 8000;
const H_MIE = 1200;

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

const ATMOSPHERE_GLSL = /* glsl */ `
const float PI = 3.141592653589793;
const float R_GROUND = 6360000.0;
const float R_TOP    = 6420000.0;
const vec3  BETA_R   = vec3( 5.802e-6, 13.558e-6, 33.1e-6 );
const float BETA_M_S = 3.996e-6;
const float BETA_M_E = 4.44e-6;
const vec3  BETA_O   = vec3( 0.650e-6, 1.881e-6, 0.085e-6 );
const float H_RAYLEIGH = 8000.0;
const float H_MIE      = 1200.0;

// Densities of the three absorbing/scattering species at altitude h.
// Ozone is a tent centred on 25 km, which is what produces the blue twilight.
vec3 speciesDensity( float h ) {
  return vec3(
    exp( -h / H_RAYLEIGH ),
    exp( -h / H_MIE ),
    max( 0.0, 1.0 - abs( h - 25000.0 ) / 15000.0 )
  );
}

vec3 extinction( vec3 od ) {
  return exp( -( BETA_R * od.x + BETA_M_E * od.y + BETA_O * od.z ) );
}

/** Far intersection of a ray with a sphere centred on the origin, or -1. */
float raySphereFar( vec3 o, vec3 d, float r ) {
  float b = dot( o, d );
  float c = dot( o, o ) - r * r;
  float disc = b * b - c;
  if ( disc < 0.0 ) return -1.0;
  return -b + sqrt( disc );
}

/** Near intersection, or -1 when the sphere is behind or missed. */
float raySphereNear( vec3 o, vec3 d, float r ) {
  float b = dot( o, d );
  float c = dot( o, o ) - r * r;
  float disc = b * b - c;
  if ( disc < 0.0 ) return -1.0;
  float t = -b - sqrt( disc );
  return t;
}

float rayleighPhase( float mu ) { return ( 3.0 / ( 16.0 * PI ) ) * ( 1.0 + mu * mu ); }

float hgPhase( float mu, float g ) {
  float g2 = g * g;
  return ( 1.0 / ( 4.0 * PI ) ) * ( 1.0 - g2 ) / pow( max( 1.0 + g2 - 2.0 * g * mu, 1e-4 ), 1.5 );
}

/** Transmittance from p to the top of the atmosphere along dir. */
vec3 sunTransmittance( vec3 p, vec3 dir ) {
  // Shadowed by the planet itself.
  if ( raySphereNear( p, dir, R_GROUND ) > 0.0 ) return vec3( 0.0 );
  float t = raySphereFar( p, dir, R_TOP );
  if ( t <= 0.0 ) return vec3( 1.0 );
  float ds = t / float( ATMO_LIGHT_STEPS );
  vec3 od = vec3( 0.0 );
  for ( int i = 0; i < ATMO_LIGHT_STEPS; i ++ ) {
    vec3 q = p + dir * ( ( float( i ) + 0.5 ) * ds );
    od += speciesDensity( length( q ) - R_GROUND ) * ds;
  }
  return extinction( od );
}

/**
 * Sky radiance looking along rd from ro (both in planet-centred metres).
 * outTransmittance is the extinction between the viewer and the far end of
 * the ray, which the cloud layer and aerial perspective reuse.
 */
vec3 atmosphereRadiance( vec3 ro, vec3 rd, vec3 sun, float tMaxLimit, out vec3 outTransmittance ) {
  float tMax = raySphereFar( ro, rd, R_TOP );
  float tGround = raySphereNear( ro, rd, R_GROUND );
  bool hitGround = tGround > 0.0;
  if ( hitGround ) tMax = min( tMax, tGround );
  tMax = min( tMax, tMaxLimit );

  float mu = dot( rd, sun );
  float pr = rayleighPhase( mu );
  float pm = hgPhase( mu, uMieG );

  vec3 sumR = vec3( 0.0 );
  vec3 sumM = vec3( 0.0 );
  vec3 od = vec3( 0.0 );
  vec3 tr = vec3( 1.0 );

  // Quadratic step distribution: the dense lower atmosphere gets the samples.
  float prev = 0.0;
  for ( int i = 0; i < ATMO_STEPS; i ++ ) {
    float f1 = float( i + 1 ) / float( ATMO_STEPS );
    float t1 = tMax * f1 * f1;
    float seg = t1 - prev;
    vec3 p = ro + rd * ( prev + seg * 0.5 );
    prev = t1;

    vec3 d = speciesDensity( length( p ) - R_GROUND ) * seg;
    od += d;
    tr = extinction( od );
    vec3 ts = sunTransmittance( p, sun );
    sumR += d.x * tr * ts;
    sumM += d.y * tr * ts;
  }

  outTransmittance = tr;

  vec3 single = ( sumR * BETA_R * pr + sumM * BETA_M_S * pm );
  // Cheap multiple-scattering: re-emit part of the single-scattered energy
  // isotropically. Without it the sky reads far too dark and oversaturated.
  vec3 multi = ( sumR * BETA_R + sumM * BETA_M_S ) * ( uMultiScatter / ( 4.0 * PI ) );
  vec3 L = ( single + multi ) * uSunIrradiance;

  if ( hitGround ) {
    // Sunlit ground bounce so the lower hemisphere of the IBL is not black.
    vec3 g = ro + rd * tMax;
    vec3 n = normalize( g );
    vec3 gs = sunTransmittance( g, sun );
    L += tr * uGroundColour * uSunIrradiance * ( max( 0.0, dot( n, sun ) ) * gs + vec3( 0.05 ) ) / PI;
  }
  return L;
}
`;

const NOISE_GLSL = /* glsl */ `
float hash13( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.zyx + 31.32 );
  return fract( ( p.x + p.y ) * p.z );
}

float vnoise3( vec3 x ) {
  vec3 i = floor( x );
  vec3 f = fract( x );
  f = f * f * ( 3.0 - 2.0 * f );
  float n000 = hash13( i );
  float n100 = hash13( i + vec3( 1.0, 0.0, 0.0 ) );
  float n010 = hash13( i + vec3( 0.0, 1.0, 0.0 ) );
  float n110 = hash13( i + vec3( 1.0, 1.0, 0.0 ) );
  float n001 = hash13( i + vec3( 0.0, 0.0, 1.0 ) );
  float n101 = hash13( i + vec3( 1.0, 0.0, 1.0 ) );
  float n011 = hash13( i + vec3( 0.0, 1.0, 1.0 ) );
  float n111 = hash13( i + vec3( 1.0, 1.0, 1.0 ) );
  return mix(
    mix( mix( n000, n100, f.x ), mix( n010, n110, f.x ), f.y ),
    mix( mix( n001, n101, f.x ), mix( n011, n111, f.x ), f.y ),
    f.z );
}

// Fixed-octave variants: a literal loop bound lets the compiler unroll, and
// the cloud march is hot enough that it matters.
float fbm3_2( vec3 p ) {
  float s = vnoise3( p ) * 0.5;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.25;
  return s / 0.75;
}

float fbm3_3( vec3 p ) {
  float s = vnoise3( p ) * 0.5;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.25;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.125;
  return s / 0.875;
}

float fbm3_4( vec3 p ) {
  float s = vnoise3( p ) * 0.5;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.25;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.125;
  p = p * 2.17 + vec3( 11.3, 7.7, 5.1 );
  s += vnoise3( p ) * 0.0625;
  return s / 0.9375;
}

/**
 * Billow noise — |2n-1| folded and inverted. Value/Perlin fbm produces smooth
 * rolling hills, which is what makes a cloud read as cotton wool; the fold puts
 * a CREASE at every zero crossing, and a stack of creases is exactly the
 * cauliflower silhouette of a convective cumulus.
 */
float billow3( vec3 p ) { return 1.0 - abs( vnoise3( p ) * 2.0 - 1.0 ); }

float billowFbm3( vec3 p ) {
  float s = billow3( p ) * 0.5;
  p = p * 2.31 + vec3( 19.3, 3.7, 11.1 );
  s += billow3( p ) * 0.25;
  p = p * 2.31 + vec3( 19.3, 3.7, 11.1 );
  s += billow3( p ) * 0.125;
  return s / 0.875;
}
`;

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * vec4( mat3( modelViewMatrix ) * position, 1.0 );
  gl_Position = p.xyww;   // depth == 1: always behind everything
}
`;

const SKY_FRAG = /* glsl */ `
precision highp float;

varying vec3 vDir;

uniform vec3  uSunDir;
uniform float uSunIrradiance;
uniform float uMultiScatter;
uniform float uMieG;
uniform vec3  uGroundColour;
uniform float uIntensity;
uniform float uMaxRadiance;
uniform float uViewAltitude;

uniform float uSunAngularRadius;
uniform float uSunDiscIntensity;

uniform float uCloudCoverage;
uniform float uCloudDensity;
uniform float uCloudBase;
uniform float uCloudThickness;
uniform float uCloudScale;
uniform vec3  uCloudOffset;
uniform float uCloudAbsorption;
uniform float uCloudGain;
uniform float uCloudAmbient;
uniform float uCloudContrast;
uniform float uCloudErosion;
uniform vec3  uSkyZenith;
uniform vec3  uSkyHorizon;

uniform float uNight;        // 0 day .. 1 full night (star / moon fade)
uniform vec3  uMoonDir;
uniform float uMoonIntensity;

${ATMOSPHERE_GLSL}
${NOISE_GLSL}

// --- cloud layer -----------------------------------------------------------
//
// SHAPE. Three fields multiplied together:
//   weather map   two very low frequencies -> local coverage and cloud TYPE, so
//                 the dome breaks into systems instead of uniform popcorn
//   base fbm      the silhouette, thresholded against coverage by a LINEAR
//                 remap (see below)
//   height profile  flat dark base, widest a third of the way up, eroded crown
//
// The single most important detail is that the coverage threshold is a LINEAR
// remap and not a smoothstep. A smoothstep flattens the noise gradient into a
// plateau with a narrow transition — a cut-out. remap01 lets the base noise's
// own gradient BE the density falloff, so the edge is as soft or as sharp as the
// noise is, which is what a real cloud boundary looks like.

float remap01( float x, float lo, float hi ) {
  return clamp( ( x - lo ) / max( hi - lo, 1e-4 ), 0.0, 1.0 );
}

/**
 * Vertical density profile. typ 0 = flat stratocumulus sheet, 1 = tall
 * convective cumulus. The base ramp is short (a cumulus base is a hard, flat
 * condensation level); the crown tapers over most of the depth.
 */
float heightProfile( float h, float typ ) {
  float baseIn = smoothstep( 0.0, mix( 0.035, 0.10, typ ), h );
  float topOut = 1.0 - smoothstep( mix( 0.34, 0.58, typ ), mix( 0.78, 1.06, typ ), h );
  // Slight waist so the widest part sits low: cumulus are wider than they are
  // tall at the base and taper upward.
  return baseIn * topOut * ( 1.0 - 0.16 * h );
}

/**
 * Low-frequency silhouette in 0..1, NOT scaled by uCloudDensity. Cheap enough
 * to be the light march's density and the view march's empty-space skip test.
 */
float cloudBase( vec3 p ) {
  float h = ( length( p ) - R_GROUND - uCloudBase ) / uCloudThickness;
  if ( h < -0.03 || h > 1.03 ) return 0.0;
  h = clamp( h, 0.0, 1.0 );
  vec3 q = ( p + uCloudOffset ) * uCloudScale;

  float region  = vnoise3( q * 0.0000165 + 19.0 );
  float region2 = vnoise3( q * 0.0000505 + 4.5 );
  float cov = clamp( uCloudCoverage * ( 0.40 + 1.15 * region ) * ( 0.80 + 0.40 * region2 ), 0.0, 0.95 );

  // HORIZON THINNING. p.xz is the horizontal offset from the viewer (ro sits
  // on the +Y axis), so this is literally "how far away is this cloud". Distant
  // cells lose coverage and lose vertical development, which is what makes a
  // real cloudscape flatten into a band instead of stamping identical popcorn
  // all the way to the horizon.
  float far = smoothstep( 9000.0, 85000.0, length( p.xz ) );
  cov *= 1.0 - 0.14 * far;

  float base = fbm3_4( q * 0.000400 );
  // Upper bound < 1 so the cores actually reach density 1 instead of asymptoting.
  float d = remap01( base, 1.0 - cov, 1.0 - cov * 0.52 );
  if ( d <= 0.0 ) return 0.0;

  float typ = clamp( 0.16 + 1.20 * region2, 0.0, 1.0 ) * ( 1.0 - 0.35 * far );
  return d * heightProfile( h, typ );
}

/**
 * Full density: base silhouette carved by two more octave families. Erosion is
 * applied as another linear remap rather than a subtraction — subtracting a
 * constant shifts the whole field down and clips it flat, remapping rescales it
 * and keeps a gradient at the new boundary.
 */
float cloudDensity( vec3 p ) {
  float d = cloudBase( p );
  if ( d <= 0.0 ) return 0.0;
  float h = clamp( ( length( p ) - R_GROUND - uCloudBase ) / uCloudThickness, 0.0, 1.0 );
  vec3 q = ( p + uCloudOffset ) * uCloudScale;

  // Billow for the cauliflower crown, plain fbm for the softer flanks.
  float erode = mix( billowFbm3( q * 0.00300 ), fbm3_2( q * 0.0135 ), 0.34 );
  // Strongest where the cloud is already thin (the silhouette) and toward the
  // top; the base stays a coherent flat sheet.
  //
  // DETAIL LOD. The march's step length grows geometrically, so by 60 km a
  // sample spans several kilometres and the 330 m erosion octave is far below
  // Nyquist: keeping it there does not add detail, it adds a moving hash of
  // aliased hard edges along the horizon. Fading it out with distance turns
  // that aliasing back into the smooth, low-contrast band a distant cloud
  // layer actually is.
  float lod = 1.0 - 0.80 * smoothstep( 14000.0, 62000.0, length( p.xz ) );
  float strength = uCloudErosion * mix( 0.20, 0.52, h ) * ( 0.62 + 0.50 * ( 1.0 - d ) ) * lod;
  d = remap01( d, erode * strength, 1.0 );
  return d * uCloudDensity;
}

/**
 * Optical depth from p toward the sun. Steps grow geometrically and are offset
 * around a cone: a sample must be shadowed by NEIGHBOURING billows, not only by
 * the column directly above it, or every cloud lights like a smooth ball.
 */
float cloudLightDepth( vec3 p, vec3 sun, vec3 ta, vec3 tb, float jitter ) {
  float ds = uCloudThickness * 0.085;
  // Jittered start, shared with the view march. Five geometric strides quantise
  // self-shadowing into concentric shells; without the offset those shells read
  // as horizontal bands across a grazing cloud deck.
  float t = ds * ( 0.25 + 0.65 * jitter );
  float acc = 0.0;
  for ( int i = 0; i < CLOUD_LIGHT_STEPS; i ++ ) {
    float a = float( i ) * 2.39996;                       // golden-angle spiral
    vec3 off = ( ta * cos( a ) + tb * sin( a ) ) * t * 0.33;
    acc += cloudBase( p + sun * t + off ) * uCloudDensity * ds;
    t += ds;
    ds *= 1.62;
  }
  // One long stride for the mass further up-sun: cheap self-shadowing from the
  // rest of the layer, which is what darkens the underside of a deep cumulus.
  acc += cloudBase( p + sun * ( t + uCloudThickness ) ) * uCloudDensity * uCloudThickness * 0.85;
  return acc;
}

/**
 * Front-to-back march of the cumulus shell. Returns premultiplied radiance,
 * writes the remaining transmittance and the distance to the first hit.
 */
vec3 marchClouds( vec3 ro, vec3 rd, vec3 sun, out float transmittance, out float firstHit ) {
  transmittance = 1.0;
  firstHit = 1e9;
  if ( uCloudDensity <= 0.001 || uCloudCoverage <= 0.001 ) return vec3( 0.0 );
  if ( raySphereNear( ro, rd, R_GROUND ) > 0.0 ) return vec3( 0.0 );   // looking at the planet

  float rBase = R_GROUND + uCloudBase;
  float rTop = R_GROUND + uCloudBase + uCloudThickness;
  float tNear = raySphereFar( ro, rd, rBase );
  float tFar = raySphereFar( ro, rd, rTop );
  if ( tFar <= 0.0 ) return vec3( 0.0 );
  tNear = max( tNear, 0.0 );
  if ( tFar <= tNear ) return vec3( 0.0 );

  float span = min( tFar - tNear, 105000.0 );

  // GEOMETRIC STEP DISTRIBUTION. A uniform march over a grazing ray put ds at
  // 5 km — larger than the 4.8 km base-noise wavelength — so the horizon band
  // was sampled below Nyquist and came out as hard-edged slabs. Starting at
  // ~1/8 of the layer thickness and growing 12% per step covers 105 km in 36
  // steps while resolving the near field properly, which is the half of the
  // dome the camera can actually see detail in.
  float ds = min( uCloudThickness * 0.090, span / float( CLOUD_STEPS ) );
  float growth = 1.12;
  // Normalise so the geometric series lands exactly on the far edge.
  float series = ( pow( growth, float( CLOUD_STEPS ) ) - 1.0 ) / ( growth - 1.0 );
  ds = max( ds, span / series );

  // Interleaved-gradient jitter of the entry point. Without it the first
  // sample plane is a visible shell boundary across the whole sky.
  float jitter = fract( sin( dot( rd.xy * 91.7 + rd.z * 47.3, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );

  float mu = dot( rd, sun );
  vec3 sunT = sunTransmittance( ro + vec3( 0.0, uCloudBase, 0.0 ), sun );
  vec3 sunCol = sunT * uSunIrradiance * uCloudGain;

  // Cone basis for the light march.
  vec3 ta = normalize( abs( sun.y ) < 0.9 ? cross( sun, vec3( 0.0, 1.0, 0.0 ) ) : vec3( 1.0, 0.0, 0.0 ) );
  vec3 tb = cross( sun, ta );

  // CEILING, self-calibrating against the sky the cloud is sitting in. Whatever
  // the phase function peaks at, a cloud may not leave here brighter than
  // uCloudContrast x the brightest sky probe. This is the hard guarantee that
  // replaces the old (absent) one: the previous shader's source term had an
  // effective single-scattering albedo of 182 and nothing bounded it at all.
  float ceilL = max( dot( uSkyHorizon, vec3( 0.2126, 0.7152, 0.0722 ) ),
                     dot( uSkyZenith,  vec3( 0.2126, 0.7152, 0.0722 ) ) ) * uCloudContrast;

  vec3 acc = vec3( 0.0 );
  float t = tNear + ds * jitter;
  for ( int i = 0; i < CLOUD_STEPS; i ++ ) {
    if ( transmittance < 0.010 || t > tNear + span ) break;
    vec3 p = ro + rd * t;
    float d = cloudDensity( p );
    if ( d > 0.0015 ) {
      if ( firstHit > 1e8 ) firstHit = t;
      float alt = clamp( ( length( p ) - R_GROUND - uCloudBase ) / uCloudThickness, 0.0, 1.0 );
      float ld = cloudLightDepth( p, sun, ta, tb, jitter );
      float tau = ld * uCloudAbsorption;

      // MULTIPLE SCATTERING, as a sum of successively dimmer, more attenuated,
      // more isotropic scattering orders (Wrenninge's octave trick). Single
      // scattering alone leaves the interior of a cumulus black and its lit rim
      // a hard white line — which IS the cut-out look. The higher orders are
      // what carry light sideways through the volume and give the interior its
      // gradient. The series is strictly decreasing, so it is bounded by
      // sum(b^i) = 1/(1-b) times the single-scatter peak.
      float a = 1.0, b = 1.0, c = 1.0;
      vec3 direct = vec3( 0.0 );
      for ( int o = 0; o < 3; o ++ ) {
        float ph = mix( hgPhase( mu, 0.48 * c ), hgPhase( mu, -0.24 * c ), 0.30 ) * 4.0 * PI;
        direct += sunCol * ( b * exp( -tau * a ) * ph );
        a *= 0.44; b *= 0.56; c *= 0.58;
      }

      // Powder / dark-edge: an optically THIN patch lit from the viewer's own
      // side scatters less back at them, so the sunward fringe of a cumulus goes
      // dark before it goes white. Only applies in backscatter (mu > 0 means we
      // are looking away from the sun, i.e. the sun is behind us).
      float powder = 1.0 - exp( -tau * 3.2 );
      direct *= mix( 1.0, 0.30 + 0.70 * powder, 0.55 * clamp( mu, 0.0, 1.0 ) );

      // AMBIENT = the sky this parcel can see. The crown sees the whole dome,
      // the base sees almost none of it (its own mass is in the way) plus a
      // little warm bounce off the ground. That asymmetry is the bright-top /
      // dark-flat-base signature; a single ambient term gives a flat white blob.
      float skyView = ( 0.42 + 0.58 * alt ) * exp( -tau * 0.08 );
      vec3 ambient = mix( uSkyHorizon, uSkyZenith, 0.30 + 0.55 * alt ) * skyView * uCloudAmbient
                   + uGroundColour * uSunIrradiance * 0.020 * ( 1.0 - alt ) * ( 0.4 + 0.6 * max( sun.y, 0.0 ) );

      vec3 S = direct + ambient;
      // Soft luminance ceiling: a cubic knee that is the identity well below
      // ceilL and asymptotic to it, applied on LUMINANCE so the cloud keeps its
      // (slightly warm) hue instead of desaturating to paper white.
      float sl = max( dot( S, vec3( 0.2126, 0.7152, 0.0722 ) ), 1e-5 );
      S *= 1.0 / pow( 1.0 + pow( sl / ceilL, 3.0 ), 0.33333 );

      // Energy-conserving segment integral: S * (1 - T) saturates AT S, so an
      // opaque cloud reaches the radiance actually incident on it and no more.
      float stepT = exp( -d * uCloudAbsorption * ds );
      acc += transmittance * S * ( 1.0 - stepT );
      transmittance *= stepT;
    }
    t += ds;
    ds *= growth;
  }
  return acc;
}

// --- stars -----------------------------------------------------------------

vec3 starField( vec3 dir ) {
  vec3 acc = vec3( 0.0 );
  vec3 g = dir * 260.0;
  vec3 c = floor( g );
  // 2x2x2 neighbourhood so stars never clip at cell borders.
  for ( int x = 0; x <= 1; x ++ )
  for ( int y = 0; y <= 1; y ++ )
  for ( int z = 0; z <= 1; z ++ ) {
    vec3 cell = c + vec3( float( x ), float( y ), float( z ) );
    float h = hash13( cell );
    if ( h < 0.985 ) continue;
    vec3 jitter = vec3( hash13( cell + 3.1 ), hash13( cell + 7.7 ), hash13( cell + 13.3 ) ) - 0.5;
    float d = length( g - ( cell + 0.5 + jitter * 0.8 ) );
    float mag = pow( hash13( cell + 21.7 ), 3.0 );
    vec3 tint = mix( vec3( 0.72, 0.82, 1.0 ), vec3( 1.0, 0.86, 0.68 ), hash13( cell + 41.3 ) );
    acc += tint * mag * exp( -d * d * 16.0 );
  }
  return acc * 2.2;
}

void main() {
  vec3 dir = normalize( vDir );
  vec3 sun = normalize( uSunDir );
  vec3 ro = vec3( 0.0, R_GROUND + uViewAltitude, 0.0 );

  vec3 viewTransmittance;
  vec3 sky = atmosphereRadiance( ro, dir, sun, 1e9, viewTransmittance );

  // --- sun disc with limb darkening ---------------------------------------
  float mu = dot( dir, sun );
  float cosR = cos( uSunAngularRadius );
  if ( mu > cosR - 0.0004 ) {
    float theta = acos( clamp( mu, -1.0, 1.0 ) );
    float r = theta / uSunAngularRadius;
    float edge = 1.0 - smoothstep( 0.97, 1.02, r );
    float md = sqrt( max( 0.0, 1.0 - min( r, 1.0 ) * min( r, 1.0 ) ) );
    // Quadratic limb-darkening law; the coefficients rise toward the blue, so
    // the rim of the disc goes visibly warmer than the centre.
    vec3 limb = 1.0 - vec3( 0.397, 0.503, 0.652 ) * ( 1.0 - md );
    vec3 discT = sunTransmittance( ro, sun );
    sky += limb * edge * uSunDiscIntensity * discT;
  }

  // --- night sky ------------------------------------------------------------
  if ( uNight > 0.001 ) {
    vec3 night = starField( dir ) * smoothstep( -0.02, 0.10, dir.y );
    float mm = dot( dir, normalize( uMoonDir ) );
    float moonR = 0.0085;
    if ( mm > cos( moonR ) - 0.0006 ) {
      float rr = acos( clamp( mm, -1.0, 1.0 ) ) / moonR;
      night += vec3( 1.0, 0.97, 0.90 ) * ( 1.0 - smoothstep( 0.95, 1.03, rr ) ) * uMoonIntensity;
    }
    night += vec3( 0.55, 0.62, 0.85 ) * pow( max( mm, 0.0 ), 220.0 ) * uMoonIntensity * 0.05;
    sky += night * uNight * viewTransmittance;
  }

  // --- clouds ---------------------------------------------------------------
  float cloudT;
  float cloudDist;
  vec3 cloud = marchClouds( ro, dir, sun, cloudT, cloudDist );
  if ( cloudT < 0.999 ) {
    // Aerial perspective on the cloud layer itself: distant cloud fades into
    // the horizon haze, which is what gives the sky its sense of scale.
    float fade = smoothstep( 46000.0, 165000.0, cloudDist );
    vec3 hazeCol = uSkyHorizon;
    cloud = mix( cloud, hazeCol * ( 1.0 - cloudT ), fade );
    cloudT = mix( cloudT, mix( cloudT, 1.0, 0.42 ), fade );
    sky = sky * cloudT + cloud;
  }

  // SOFT clamp, not a hard one. A hard min() turns the sun disc into a flat
  // plateau, which the bloom downsampler then reads as a uniform bright DISC
  // instead of a peak with falloff. x/(1+x/M) is the identity for small x and
  // asymptotic to uMaxRadiance, so the disc keeps its limb gradient while the
  // PMREM integrator never sees an unbounded spike.
  sky = max( sky * uIntensity, vec3( 0.0 ) );
  sky = sky / ( 1.0 + sky / uMaxRadiance );
  gl_FragColor = vec4( sky, 1.0 );
}
`;

// ---------------------------------------------------------------------------
// Aerial perspective — global fog chunk replacement
// ---------------------------------------------------------------------------

/**
 * Live uniforms shared by EVERY lit material in the scene.
 *
 * They are injected into `THREE.ShaderLib[*].uniforms` as Float32Arrays.
 * `UniformsUtils.clone` deep-copies Colors/Vectors but assigns anything else by
 * reference, so all materials end up pointing at these exact arrays and a
 * single write per frame updates the whole scene. (Adding uniforms through
 * `onBeforeCompile` instead would clobber other modules' hooks.)
 */
export const aerialUniforms = {
  sunDir: new Float32Array([0, 1, 0]),
  zenith: new Float32Array([0.12, 0.2, 0.38]),
  horizon: new Float32Array([0.5, 0.6, 0.75]),
  sunHaze: new Float32Array([1.0, 0.8, 0.6]),
  params: new Float32Array([1.0, 900, 0.0, 1.0]), // strength, height scale, mieBoost, distance scale
};

const FOG_PARS_FRAGMENT = /* glsl */ `
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying vec3 vFogWorldPos;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
  uniform vec3  apexAerialSunDir;
  uniform vec3  apexAerialZenith;
  uniform vec3  apexAerialHorizon;
  uniform vec3  apexAerialSunHaze;
  uniform vec4  apexAerialParams;
#endif
`;

// Reconstructed from `mvPosition` rather than `transformed` so it works for
// every shader that includes this chunk — instanced, batched, skinned, or a
// hand-written ShaderMaterial from another module that never declares
// `transformed`. viewMatrix's rotation is orthonormal, so its inverse is its
// transpose and world = Rᵀ·view + cameraPosition exactly.
const FOG_VERTEX = /* glsl */ `
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vFogWorldPos = transpose( mat3( viewMatrix ) ) * mvPosition.xyz + cameraPosition;
#endif
`;

const FOG_PARS_VERTEX = /* glsl */ `
#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogWorldPos;
#endif
`;

/**
 * Directional aerial perspective.
 *
 * Instead of one flat fog colour we integrate an exponential-with-altitude
 * air density along the view ray and tint the in-scattered light by where the
 * ray is looking: cool overhead, pale at the horizon, and hot in a Mie lobe
 * around the sun. That single change is most of what separates "3D scene with
 * fog" from "photographed landscape".
 */
const FOG_FRAGMENT = /* glsl */ `
#ifdef USE_FOG
  {
    vec3 apexRay = vFogWorldPos - cameraPosition;
    float apexDist = max( length( apexRay ), 1e-4 );
    vec3 apexDir = apexRay / apexDist;

    // Analytic integral of exp(-y/H) along the ray, in "metres of sea-level air".
    float apexH = apexAerialParams.y;
    float apexY0 = max( cameraPosition.y, -50.0 );
    float apexDy = apexDir.y;
    float apexAir;
    if ( abs( apexDy ) < 1e-4 ) {
      apexAir = apexDist * exp( -apexY0 / apexH );
    } else {
      apexAir = ( apexH / apexDy ) * ( exp( -apexY0 / apexH ) - exp( -( apexY0 + apexDy * apexDist ) / apexH ) );
    }
    apexAir = max( apexAir, 0.0 );

    float apexAmount = 1.0 - exp( -apexAir * fogDensity * apexAerialParams.x );

    float apexMu = dot( apexDir, apexAerialSunDir );
    float apexG = 0.72;
    float apexPhase = ( 1.0 - apexG * apexG ) / pow( max( 1.0 + apexG * apexG - 2.0 * apexG * apexMu, 1e-4 ), 1.5 );
    float apexUp = clamp( apexDir.y * 1.8 + 0.12, 0.0, 1.0 );

    vec3 apexScatter = mix( apexAerialHorizon, apexAerialZenith, apexUp );
    apexScatter += apexAerialSunHaze * apexPhase * apexAerialParams.z;

    // apexScatter is ALREADY an absolute radiance (the sky's own probes, times
    // the sky's intensity), so it is the answer on its own. Multiplying it by
    // fogColor — a hue-normalised colour scaled by whatever the caller felt
    // like — tinted the haze twice and detached its brightness from the sky it
    // is supposed to fade into. fogColor stays declared for other readers.
    gl_FragColor.rgb = mix( gl_FragColor.rgb, apexScatter, apexAmount );
  }
#endif
`;

let aerialInstalled = false;

/** Patch three's fog chunks once, before any program is compiled. */
export function installAerialPerspective() {
  if (aerialInstalled) return;
  aerialInstalled = true;

  THREE.ShaderChunk.fog_pars_fragment = FOG_PARS_FRAGMENT;
  THREE.ShaderChunk.fog_pars_vertex = FOG_PARS_VERTEX;
  THREE.ShaderChunk.fog_vertex = FOG_VERTEX;
  THREE.ShaderChunk.fog_fragment = FOG_FRAGMENT;

  const extra = {
    apexAerialSunDir: { value: aerialUniforms.sunDir },
    apexAerialZenith: { value: aerialUniforms.zenith },
    apexAerialHorizon: { value: aerialUniforms.horizon },
    apexAerialSunHaze: { value: aerialUniforms.sunHaze },
    apexAerialParams: { value: aerialUniforms.params },
  };
  for (const name of Object.keys(THREE.ShaderLib)) {
    const lib = THREE.ShaderLib[name];
    if (!lib || !lib.uniforms || !lib.uniforms.fogColor) continue;
    Object.assign(lib.uniforms, extra);
  }
}

installAerialPerspective();

// ---------------------------------------------------------------------------
// Time-of-day presets
// ---------------------------------------------------------------------------

/**
 * Each preset is a complete look: clock time, air clarity, cloud state and an
 * exposure compensation in stops applied on top of the metered EV100.
 */
export const TIME_OF_DAY = {
  dawn: { hour: 5.9, turbidity: 3.4, coverage: 0.42, density: 1.0, ev: -0.15 },
  sunrise: { hour: 6.8, turbidity: 3.8, coverage: 0.40, density: 1.0, ev: -0.1 },
  morning: { hour: 9.4, turbidity: 2.8, coverage: 0.34, density: 0.95, ev: 0.0 },
  noon: { hour: 12.5, turbidity: 2.4, coverage: 0.28, density: 0.9, ev: 0.0 },
  afternoon: { hour: 15.2, turbidity: 2.7, coverage: 0.34, density: 0.95, ev: 0.0 },
  golden: { hour: 17.7, turbidity: 3.4, coverage: 0.40, density: 1.05, ev: 0.15 },
  sunset: { hour: 19.1, turbidity: 4.2, coverage: 0.44, density: 1.1, ev: 0.35 },
  dusk: { hour: 20.1, turbidity: 3.6, coverage: 0.40, density: 1.0, ev: 0.5 },
  night: { hour: 22.0, turbidity: 2.6, coverage: 0.30, density: 0.85, ev: 0.6 },
};

// Solar geometry for a mid-latitude summer afternoon. Chosen so the engine's
// existing shot hours land where they should: 10.4 -> high morning, 15.2 -> 36
// degrees, 17.6 -> golden hour, 19.4 -> below the horizon.
const LATITUDE = THREE.MathUtils.degToRad(45);
const DECLINATION = THREE.MathUtils.degToRad(10);

// ---------------------------------------------------------------------------
// Sky
// ---------------------------------------------------------------------------

const _v3 = new THREE.Vector3();

export class Sky {
  constructor(opts = {}) {
    this.uniforms = {
      uSunDir: { value: new THREE.Vector3(0.3, 0.55, -0.78).normalize() },
      uSunIrradiance: { value: opts.sunIrradiance ?? 22.0 },
      uMultiScatter: { value: opts.multiScatter ?? 1.35 },
      uMieG: { value: opts.mieG ?? 0.76 },
      uGroundColour: { value: new THREE.Vector3(0.14, 0.13, 0.11) },
      uIntensity: { value: opts.intensity ?? 0.21 },
      uMaxRadiance: { value: opts.maxRadiance ?? 40 },
      uViewAltitude: { value: opts.altitude ?? 220 },

      uSunAngularRadius: { value: 0.0055 },
      // The disc has to be the unambiguously brightest thing in any frame it is
      // in — 26 put it at 5.5 scene units, level with a sunlit cloud, so the
      // bloom could not tell them apart. 220 lands it at ~21 after the soft
      // ceiling — comfortably the hottest thing in any frame — and the post
      // stack's firefly clamp is what bounds its bloom contribution.
      uSunDiscIntensity: { value: opts.sunDiscIntensity ?? 220 },

      uCloudCoverage: { value: opts.cloudCoverage ?? 0.42 },
      uCloudDensity: { value: opts.cloudDensity ?? 0.95 },
      uCloudBase: { value: opts.cloudBase ?? 1750 },
      uCloudThickness: { value: opts.cloudThickness ?? 1500 },
      uCloudScale: { value: opts.cloudScale ?? 1.0 },
      uCloudOffset: { value: new THREE.Vector3() },
      uCloudAbsorption: { value: opts.cloudAbsorption ?? 0.0055 },
      // CLOUD RADIANCE. Scattering albedo scale on the direct term. The march is
      // energy conserving (S * (1 - T), saturating at S), so an opaque sunlit
      // face reaches sunTransmittance * uSunIrradiance * gain * phaseSum and no
      // more — and `uCloudContrast` puts a hard soft-ceiling on top of that.
      // Historical note, because this is where a catastrophic bug lived: the old
      // source term divided by the extinction, cancelling density and leaving a
      // single-scattering albedo of 1 / uCloudAbsorption = 182. Sunlit cumulus
      // left the shader at 4-24 radiance against a 0.18 sky and whited out every
      // frame that contained the sun. Nothing in this file may reintroduce an
      // unbounded source term.
      uCloudGain: { value: opts.cloudGain ?? 0.46 },
      /** Fraction of the sky's own radiance a cloud parcel scatters back. <= 1. */
      uCloudAmbient: { value: opts.cloudAmbient ?? 1.00 },
      /** Hard ceiling on cloud radiance as a multiple of the brightest sky probe. */
      uCloudContrast: { value: opts.cloudContrast ?? 3.4 },
      /** How hard the detail octaves carve the silhouette. 0 = smooth blobs. */
      uCloudErosion: { value: opts.cloudErosion ?? 1.0 },
      uSkyZenith: { value: new THREE.Vector3(0.12, 0.2, 0.38) },
      uSkyHorizon: { value: new THREE.Vector3(0.5, 0.6, 0.75) },

      uNight: { value: 0 },
      uMoonDir: { value: new THREE.Vector3(-0.4, 0.6, 0.7).normalize() },
      uMoonIntensity: { value: 14 },
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      defines: { ATMO_STEPS: 16, ATMO_LIGHT_STEPS: 5, CLOUD_STEPS: 36, CLOUD_LIGHT_STEPS: 5 },
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: true,
    });

    // A cheap twin used only for the PMREM bake. It shares the uniform OBJECTS
    // (not a clone), so the two can never drift out of sync, but compiles with
    // a much lower step count — the irradiance integral does not care.
    this.envMaterial = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      defines: { ATMO_STEPS: 10, ATMO_LIGHT_STEPS: 3, CLOUD_STEPS: 14, CLOUD_LIGHT_STEPS: 3 },
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: false,
    });

    const geo = new THREE.BoxGeometry(2, 2, 2);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1000;
    this.mesh.name = 'Sky';

    this.envMesh = new THREE.Mesh(geo, this.envMaterial);
    this.envMesh.frustumCulled = false;
    this.envMesh.name = 'SkyEnv';

    /** Unit vector origin -> sun. Read-only for consumers. */
    this.sunDirection = this.uniforms.uSunDir.value;

    this.windSpeed = opts.windSpeed ?? 9.0;   // metres/second of cloud drift
    this.time = 0;
    this.northOffset = opts.northOffset ?? 118;
    this.timeOfDay = 15.2;
    this.preset = 'afternoon';
    this.turbidity = 2.7;

    /** Cached radiance probes, refreshed whenever the sky changes. */
    this.zenithRadiance = new THREE.Color();
    this.horizonRadiance = new THREE.Color();
    this.sunHazeRadiance = new THREE.Color();
    this.sunTransmittance = new THREE.Color(1, 1, 1);
    this._dirty = true;

    this.setTimeOfDay(opts.timeOfDay ?? 15.2);
  }

  // -- sun placement --------------------------------------------------------

  /** Position the sun from elevation/azimuth in DEGREES. */
  setSun(elevationDeg, azimuthDeg) {
    const phi = THREE.MathUtils.degToRad(90 - elevationDeg);
    const theta = THREE.MathUtils.degToRad(azimuthDeg);
    this.uniforms.uSunDir.value.setFromSphericalCoords(1, phi, theta);
    this.elevation = elevationDeg;
    this.azimuth = azimuthDeg;
    this._afterSunMove();
    return this;
  }

  /**
   * Set clock time (0..24) using real solar geometry for a 45-degree latitude
   * summer day, then retune air clarity for the elevation.
   */
  setTimeOfDay(hours) {
    this.timeOfDay = ((hours % 24) + 24) % 24;
    const H = THREE.MathUtils.degToRad((this.timeOfDay - 12) * 15);
    const sinEl =
      Math.sin(DECLINATION) * Math.sin(LATITUDE) +
      Math.cos(DECLINATION) * Math.cos(LATITUDE) * Math.cos(H);
    const el = Math.asin(THREE.MathUtils.clamp(sinEl, -1, 1));
    const cosEl = Math.max(1e-4, Math.cos(el));
    let cosA = (Math.sin(DECLINATION) - Math.sin(el) * Math.sin(LATITUDE)) / (cosEl * Math.cos(LATITUDE));
    cosA = THREE.MathUtils.clamp(cosA, -1, 1);
    // Azimuth from north, mirrored about solar noon.
    let az = THREE.MathUtils.radToDeg(Math.acos(cosA));
    if (H > 0) az = 360 - az;
    this.setSun(THREE.MathUtils.radToDeg(el), az + this.northOffset);

    // Thicker, hazier air near the horizon; ozone does the twilight colour, so
    // turbidity only has to handle the dust/aerosol part.
    const low = THREE.MathUtils.clamp(1 - THREE.MathUtils.radToDeg(el) / 25, 0, 1);
    this.turbidity = 2.4 + low * 2.2;
    this.uniforms.uMieG.value = 0.74 + low * 0.06;
    return this;
  }

  /**
   * Apply a named look from `TIME_OF_DAY`. Returns the preset so the caller can
   * read `ev` (exposure compensation in stops) if it wants to.
   */
  setPreset(name) {
    const p = TIME_OF_DAY[name];
    if (!p) return null;
    this.preset = name;
    this.setTimeOfDay(p.hour);
    this.setClouds({ coverage: p.coverage, density: p.density });
    this.exposureCompensation = p.ev;
    return p;
  }

  /** Cloud layer controls; `weather/weather.js` drives these. */
  setClouds({ coverage, density, scale, base, thickness, height,
              gain, ambient, contrast, erosion } = {}) {
    const u = this.uniforms;
    if (coverage !== undefined) u.uCloudCoverage.value = coverage;
    if (density !== undefined) u.uCloudDensity.value = density;
    if (scale !== undefined) u.uCloudScale.value = scale;
    if (base !== undefined) u.uCloudBase.value = base;
    // Legacy key: the old API used a unitless "height" multiplier.
    if (height !== undefined && base === undefined) u.uCloudBase.value = 1200 + height * 1400;
    if (thickness !== undefined) u.uCloudThickness.value = thickness;
    if (gain !== undefined) u.uCloudGain.value = gain;
    if (ambient !== undefined) u.uCloudAmbient.value = ambient;
    if (contrast !== undefined) u.uCloudContrast.value = contrast;
    if (erosion !== undefined) u.uCloudErosion.value = erosion;
    this._dirty = true;
    return this;
  }

  // -- derived lighting quantities -----------------------------------------

  _afterSunMove() {
    this._dirty = true;
    const y = this.sunDirection.y;
    // Night ramps in once the sun is a few degrees down (civil twilight).
    this.uniforms.uNight.value = THREE.MathUtils.clamp((-y - 0.02) / 0.16, 0, 1);
    // Keep the moon roughly opposite the sun so night races are cross-lit.
    this.uniforms.uMoonDir.value.set(-this.sunDirection.x, Math.max(0.35, -y * 0.8 + 0.4), -this.sunDirection.z).normalize();
    this._refreshProbes();
  }

  /** Re-evaluate the JS atmosphere for the handful of directions we light with. */
  _refreshProbes() {
    const sun = this.sunDirection;
    const alt = this.uniforms.uViewAltitude.value;
    const irr = this.uniforms.uSunIrradiance.value;
    const ms = this.uniforms.uMultiScatter.value;
    const g = this.uniforms.uMieG.value;
    const opts = { altitude: alt, irradiance: irr, multiScatter: ms, mieG: g };

    sampleSkyRadiance(_v3.set(0, 1, 0), sun, opts, this.zenithRadiance);

    // Horizon average: four cardinal directions relative to the sun azimuth.
    const sx = sun.x, sz = sun.z;
    const len = Math.hypot(sx, sz) || 1;
    const ax = sx / len, az = sz / len;
    const tmp = new THREE.Color();
    this.horizonRadiance.setRGB(0, 0, 0, THREE.LinearSRGBColorSpace);
    const dirs = [
      [ax, 0.09, az], [-ax, 0.09, -az], [-az, 0.09, ax], [az, 0.09, -ax],
    ];
    for (const d of dirs) {
      sampleSkyRadiance(_v3.set(d[0], d[1], d[2]).normalize(), sun, opts, tmp);
      this.horizonRadiance.add(tmp);
    }
    this.horizonRadiance.multiplyScalar(0.25);

    // The bright lobe just above the sun — the colour aerial perspective picks
    // up when you look into the light.
    sampleSkyRadiance(_v3.set(ax, 0.14, az).normalize(), sun, opts, this.sunHazeRadiance);

    atmosphereTransmittance(alt, sun.y, opts, this.sunTransmittance);
    this._dirty = false;

    const zen = this.zenithRadiance;
    const hor = this.horizonRadiance;
    this.uniforms.uSkyZenith.value.set(zen.r, zen.g, zen.b);
    this.uniforms.uSkyHorizon.value.set(hor.r, hor.g, hor.b);
  }

  /**
   * Direct sunlight colour (linear, normalised to peak 1) — the real
   * atmospheric transmittance along the sun ray, so sunsets redden correctly
   * instead of being faked with a gradient.
   */
  sunColour(target = new THREE.Color()) {
    if (this._dirty) this._refreshProbes();
    const t = this.sunTransmittance;
    const m = Math.max(t.r, t.g, t.b, 1e-5);
    return target.setRGB(t.r / m, t.g / m, t.b / m, THREE.LinearSRGBColorSpace);
  }

  /**
   * Relative direct-sun brightness, 0 at/below the horizon and 1 with the sun
   * overhead. This is the luminous transmittance, not a curve fit — it already
   * includes the horizon extinction, so the key light dims correctly at dusk.
   */
  sunIntensity() {
    if (this.sunDirection.y <= 0.0) return 0;
    if (this._dirty) this._refreshProbes();
    const t = this.sunTransmittance;
    const lum = 0.2126 * t.r + 0.7152 * t.g + 0.0722 * t.b;
    // Cosine falloff of the disc plus extinction, normalised to ~1 at zenith.
    return THREE.MathUtils.clamp(lum * 1.06, 0, 1);
  }

  /** Ambient sky tint for the hemisphere fill and fog: hue-accurate, unit level. */
  skyColour(target = new THREE.Color()) {
    if (this._dirty) this._refreshProbes();
    target.copy(this.zenithRadiance).lerp(this.horizonRadiance, 0.55);
    const m = Math.max(target.r, target.g, target.b, 1e-5);
    return target.multiplyScalar(1 / m);
  }

  /**
   * Average sky radiance in the SAME scene-referred units the sky mesh emits
   * (i.e. after `uIntensity`). The exposure meter and the ambient balance both
   * read this, so it has to be the number the renderer actually sees.
   */
  averageLuminance() {
    if (this._dirty) this._refreshProbes();
    const z = this.zenithRadiance, h = this.horizonRadiance;
    const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    return (0.45 * lum(z) + 0.55 * lum(h)) * this.uniforms.uIntensity.value;
  }

  update(dt) {
    this.time += dt;
    const d = this.time * this.windSpeed;
    this.uniforms.uCloudOffset.value.set(d, 0, d * 0.42);
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.envMaterial.dispose();
  }
}

// ---------------------------------------------------------------------------
// JS mirror of the GLSL atmosphere
// ---------------------------------------------------------------------------

function densities(h) {
  return [
    Math.exp(-h / H_RAYLEIGH),
    Math.exp(-h / H_MIE),
    Math.max(0, 1 - Math.abs(h - 25000) / 15000),
  ];
}

function extinctionOf(od, out) {
  for (let i = 0; i < 3; i++) {
    out[i] = Math.exp(-(BETA_R[i] * od[0] + BETA_M_E * od[1] + BETA_O[i] * od[2]));
  }
  return out;
}

function sphereFar(ox, oy, oz, dx, dy, dz, r) {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  return -b + Math.sqrt(disc);
}

function sphereNear(ox, oy, oz, dx, dy, dz, r) {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  return -b - Math.sqrt(disc);
}

const _od = [0, 0, 0];
const _ex = [0, 0, 0];
const _ts = [0, 0, 0];

function transmittanceAt(px, py, pz, dx, dy, dz, steps, out) {
  if (sphereNear(px, py, pz, dx, dy, dz, R_GROUND) > 0) { out[0] = out[1] = out[2] = 0; return out; }
  const t = sphereFar(px, py, pz, dx, dy, dz, R_TOP);
  if (t <= 0) { out[0] = out[1] = out[2] = 1; return out; }
  const ds = t / steps;
  _od[0] = _od[1] = _od[2] = 0;
  for (let i = 0; i < steps; i++) {
    const s = (i + 0.5) * ds;
    const qx = px + dx * s, qy = py + dy * s, qz = pz + dz * s;
    const d = densities(Math.hypot(qx, qy, qz) - R_GROUND);
    _od[0] += d[0] * ds; _od[1] += d[1] * ds; _od[2] += d[2] * ds;
  }
  return extinctionOf(_od, out);
}

/**
 * Transmittance of the whole atmosphere along the sun ray from `altitude`.
 * Used for the key-light colour.
 */
export function atmosphereTransmittance(altitude, sunY, opts, target = new THREE.Color()) {
  const oy = R_GROUND + altitude;
  const dy = sunY;
  const dh = Math.sqrt(Math.max(0, 1 - dy * dy));
  const out = [1, 1, 1];
  transmittanceAt(0, oy, 0, dh, dy, 0, 8, out);
  return target.setRGB(out[0], out[1], out[2], THREE.LinearSRGBColorSpace);
}

/**
 * Sky radiance along `dir` — the JS twin of `atmosphereRadiance()` in the
 * shader. Cheap enough to call a handful of times whenever the sky changes.
 */
export function sampleSkyRadiance(dir, sun, opts = {}, target = new THREE.Color()) {
  const steps = opts.steps ?? 12;
  const lightSteps = opts.lightSteps ?? 4;
  const irr = opts.irradiance ?? 22;
  const ms = opts.multiScatter ?? 1.35;
  const g = opts.mieG ?? 0.76;
  const alt = opts.altitude ?? 220;

  const ox = 0, oy = R_GROUND + alt, oz = 0;
  const dx = dir.x, dy = dir.y, dz = dir.z;

  let tMax = sphereFar(ox, oy, oz, dx, dy, dz, R_TOP);
  const tg = sphereNear(ox, oy, oz, dx, dy, dz, R_GROUND);
  if (tg > 0) tMax = Math.min(tMax, tg);

  const mu = dx * sun.x + dy * sun.y + dz * sun.z;
  const pr = (3 / (16 * Math.PI)) * (1 + mu * mu);
  const g2 = g * g;
  const pm = (1 / (4 * Math.PI)) * ((1 - g2) / Math.pow(Math.max(1 + g2 - 2 * g * mu, 1e-4), 1.5));

  const sumR = [0, 0, 0];
  const sumM = [0, 0, 0];
  const od = [0, 0, 0];
  let prev = 0;
  for (let i = 0; i < steps; i++) {
    const f1 = (i + 1) / steps;
    const t1 = tMax * f1 * f1;
    const seg = t1 - prev;
    const s = prev + seg * 0.5;
    prev = t1;
    const px = ox + dx * s, py = oy + dy * s, pz = oz + dz * s;
    const d = densities(Math.hypot(px, py, pz) - R_GROUND);
    od[0] += d[0] * seg; od[1] += d[1] * seg; od[2] += d[2] * seg;
    extinctionOf(od, _ex);
    transmittanceAt(px, py, pz, sun.x, sun.y, sun.z, lightSteps, _ts);
    for (let c = 0; c < 3; c++) {
      sumR[c] += d[0] * seg * _ex[c] * _ts[c];
      sumM[c] += d[1] * seg * _ex[c] * _ts[c];
    }
  }

  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const single = sumR[c] * BETA_R[c] * pr + sumM[c] * BETA_M_S * pm;
    const multi = (sumR[c] * BETA_R[c] + sumM[c] * BETA_M_S) * (ms / (4 * Math.PI));
    out[c] = (single + multi) * irr;
  }
  return target.setRGB(out[0], out[1], out[2], THREE.LinearSRGBColorSpace);
}
