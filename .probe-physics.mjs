#!/usr/bin/env node
/** Headless physics soak test: drive N sim steps and dump vehicle telemetry. */
import { chromium } from 'playwright-core';
const HOME = process.env.HOME;
const { existsSync } = await import('node:fs');
const EXECUTABLES = [
  `${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  `${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const executablePath = EXECUTABLES.find((p) => existsSync(p));
const url = process.argv[2] ?? 'http://localhost:5208';
const steps = parseInt(process.argv[3] ?? '3600', 10);

const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
const logs = [];
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') logs.push(`[error] ${m.text()}`); });

await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => window.__APEX__ && window.__APEX__.ready === true, null, { timeout: 120000 });

const res = await page.evaluate(async (n) => {
  const api = window.__APEX__;
  api.pause();
  const eng = api.engine;
  const cars = eng.field.cars;
  const c = eng.circuit;
  // Reset the field onto the racing line at pace.
  cars.forEach((car, i) => {
    const s = c.wrapS(i * -12);
    car.vehicle.reset({ s, lateral: c.racingLineOffset(s), speed: 40 });
  });
  const stat = {
    maxLat: 0, maxSpeed: 0, minSpeed: 1e9, offTrack: 0, nan: 0,
    maxG: 0, maxGLong: 0, minGLong: 0, maxSusp: 0, minSusp: 0,
    maxRpm: 0, spins: 0, laps: 0, maxLoad: 0, maxTyre: 0, maxBrake: 0,
    airborne: 0, maxHeave: 0, minHeave: 0, maxPitch: 0, maxRoll: 0,
  };
  const P = cars[0].vehicle;
  let lastS = P.trackS;
  let t0 = performance.now();
  for (let i = 0; i < n; i++) {
    eng.step(1 / 60);
    for (const car of cars) {
      const v = car.vehicle;
      if (!Number.isFinite(v.position.x) || !Number.isFinite(v.u) || !Number.isFinite(v.heave)) stat.nan++;
      const al = Math.abs(v.trackLateral);
      if (al > stat.maxLat) stat.maxLat = al;
      if (al > c.halfWidth + 1.5) stat.offTrack++;
      if (Math.abs(v.slipAngle[2]) > 0.5) stat.spins++;
      if (v.airborne) stat.airborne++;
    }
    stat.maxSpeed = Math.max(stat.maxSpeed, P.speed);
    stat.minSpeed = Math.min(stat.minSpeed, P.speed);
    stat.maxG = Math.max(stat.maxG, Math.abs(P.gLat));
    stat.maxGLong = Math.max(stat.maxGLong, P.gLong);
    stat.minGLong = Math.min(stat.minGLong, P.gLong);
    stat.maxSusp = Math.max(stat.maxSusp, ...P.suspension);
    stat.minSusp = Math.min(stat.minSusp, ...P.suspension);
    stat.maxHeave = Math.max(stat.maxHeave, P.heave);
    stat.minHeave = Math.min(stat.minHeave, P.heave);
    stat.maxPitch = Math.max(stat.maxPitch, Math.abs(P.pitchBody));
    stat.maxRoll = Math.max(stat.maxRoll, Math.abs(P.rollBody));
    stat.maxRpm = Math.max(stat.maxRpm, P.rpm);
    stat.maxLoad = Math.max(stat.maxLoad, ...P.wheelLoad);
    stat.maxTyre = Math.max(stat.maxTyre, ...P.tyreTemp);
    stat.maxBrake = Math.max(stat.maxBrake, ...P.brakeTemp);
    if (lastS - P.trackS > c.length * 0.5) stat.laps++;
    lastS = P.trackS;
  }
  const ms = performance.now() - t0;
  return {
    ...stat,
    simMsPerStep: ms / n,
    lapTime: stat.laps > 0 ? (n / 60) / stat.laps : null,
    circuitLength: c.length,
    halfWidth: c.halfWidth,
    final: {
      speed: P.speedKph, gear: P.gear, rpm: P.rpm, lateral: P.trackLateral,
      rideF: P._rideFront, rideR: P._rideRear,
      tyreTemp: P.tyreTemp.map((x) => Math.round(x)),
      tyreWear: P.tyreWear.map((x) => +x.toFixed(3)),
      pressure: P.tyrePressure.map((x) => +x.toFixed(2)),
      brakeTemp: P.brakeTemp.map((x) => Math.round(x)),
      load: P.wheelLoad.map((x) => Math.round(x)),
      susp: P.suspension.map((x) => +x.toFixed(4)),
      ers: +(P.ers / P.cfg.ersCapacityJ).toFixed(2),
      dirty: +P.wake.dirty.toFixed(2), tow: +P.wake.tow.toFixed(2),
    },
    lateralSpread: cars.map((x) => +x.vehicle.trackLateral.toFixed(1)),
    speeds: cars.map((x) => Math.round(x.vehicle.speedKph)),
  };
}, steps);

console.log(JSON.stringify(res, null, 2));
if (logs.length) console.error('PAGE LOGS:\n' + logs.slice(0, 20).join('\n'));
await browser.close();
