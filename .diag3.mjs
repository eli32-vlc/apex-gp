import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const HOME = process.env.HOME;
const EX = [`${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,`${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p=>existsSync(p));
const b = await chromium.launch({ executablePath: EX, headless: true, args:['--use-angle=metal','--mute-audio'] });
const p = await b.newPage({ viewport:{width:640,height:360} });
p.on('pageerror', e => console.log('ERR ' + e.message));
await p.goto('http://localhost:5208', { waitUntil:'load', timeout:120000 });
await p.waitForFunction(() => window.__APEX__?.ready === true, null, { timeout:120000 });
const n = parseInt(process.argv[2] ?? '900', 10);
console.log(JSON.stringify(await p.evaluate((N) => {
  const eng = window.__APEX__.engine;
  window.__APEX__.pause();
  const c = eng.circuit;
  eng.field.cars.forEach((car, i) => {
    const s = c.wrapS(-i * 14);
    car.vehicle.reset({ s, lateral: c.racingLineOffset(s), speed: 45 });
  });
  const V = eng.field.cars[0].vehicle;
  const tr = [];
  for (let i = 0; i < N; i++) {
    eng.step(1/60);
    if (i % 30 === 0) tr.push({
      i, kph: +V.speedKph.toFixed(0), lat: +V.trackLateral.toFixed(2), s: +V.trackS.toFixed(0),
      gear: V.gear, rpm: Math.round(V.rpm), thr: +V.controls.throttle.toFixed(2), brk: +V.controls.brake.toFixed(2),
      str: +V.controls.steer.toFixed(2), gLat: +V.gLat.toFixed(2), gLng: +V.gLong.toFixed(2),
      sa: V.slipAngle.map(x=>+x.toFixed(2)), sr: V.slipRatio.map(x=>+x.toFixed(2)),
      load: V.wheelLoad.map(x=>Math.round(x)), heave: +V.heave.toFixed(3), pit: +V.pitchBody.toFixed(4), rol: +V.rollBody.toFixed(4),
      us: +V.understeer.toFixed(2), air: V.airborne,
    });
  }
  return { tr, lat: eng.field.cars.map(x=>+x.vehicle.trackLateral.toFixed(1)) };
}, n), null, 1));
await b.close();
