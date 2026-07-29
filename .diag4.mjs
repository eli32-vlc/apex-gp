import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const HOME = process.env.HOME;
const EX = [`${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,`${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p=>existsSync(p));
const b = await chromium.launch({ executablePath: EX, headless: true, args:['--use-angle=metal','--mute-audio'] });
const p = await b.newPage({ viewport:{width:640,height:360} });
p.on('pageerror', e => console.log('ERR ' + e.message));
await p.goto('http://localhost:5208', { waitUntil:'load', timeout:120000 });
await p.waitForFunction(() => window.__APEX__?.ready === true, null, { timeout:120000 });
console.log(await p.evaluate(() => {
  const eng = window.__APEX__.engine;
  window.__APEX__.pause();
  const V = eng.field.cars[0].vehicle;
  V.surfaceProbe = null;
  V.circuit = null;                      // free plane: pure vehicle response
  const lines = [];
  // --- steady-state skidpad sweep: peak lateral g at a set speed -----------
  for (const spd of [20, 30, 40, 55, 70, 85]) {
    let best = 0, bestSteer = 0, bestBeta = 0;
    for (let st = 0.05; st <= 1.0; st += 0.05) {
      V.circuit = null;
      V.yaw = 0; V.yawRate = 0; V.u = spd; V.v = 0;
      V.heave = 0; V.heaveVel = 0; V.pitchBody = 0; V.pitchVel = 0; V.rollBody = 0; V.rollVel = 0;
      for (let i = 0; i < 4; i++) { V.wheelZ[i] = 0; V.wheelZVel[i] = 0; V.wheelOmega[i] = spd / 0.36; V.slipRatio[i] = 0; V.tanAlpha[i] = 0; V.tyreTemp[i] = 100; }
      V.gLat = 0; V.gLong = 0;
      V.trackS = 0; V.trackLateral = 0; V._slope = 0; V._halfWidth = 7.6; V._kerbHere = 0; V._trackHeading = 0;
      V.gear = V._gearForSpeed(spd);
      for (let i = 0; i < 400; i++) {
        V.setControls({ steer: st, throttle: 0.35, brake: 0, autoGearbox: true });
        V.u = spd;      // hold speed: this is a steady-state lateral test
        V.step(1/60);
      }
      const g = Math.abs(V.gLat);
      if (g > best) { best = g; bestSteer = st; bestBeta = Math.atan2(V.v, V.u); }
    }
    lines.push(`skidpad v=${spd} m/s  peak gLat=${best.toFixed(2)} g  at steer=${bestSteer.toFixed(2)}  beta=${(bestBeta*57.3).toFixed(1)}deg  limitModel=${(V.corneringLimit(spd)/9.81).toFixed(2)} g`);
  }
  // --- straight-line acceleration -----------------------------------------
  V.circuit = null; V.yaw = 0; V.yawRate = 0; V.u = 0.5; V.v = 0;
  V.heave = 0; V.heaveVel = 0; V.pitchBody = 0; V.pitchVel = 0; V.rollBody = 0; V.rollVel = 0;
  for (let i = 0; i < 4; i++) { V.wheelZ[i]=0; V.wheelZVel[i]=0; V.wheelOmega[i]=1.4; V.slipRatio[i]=0; V.tanAlpha[i]=0; V.tyreTemp[i]=100; }
  V.gear = 1; V.rpm = 4200; V.gLat = 0; V.gLong = 0; V.boost = 0;
  V._slope = 0; V._halfWidth = 7.6; V._kerbHere = 0; V._trackHeading = 0; V.trackS = 0; V.trackLateral = 0;
  let t100 = null, t200 = null, t300 = null, dist = 0;
  for (let i = 0; i < 60 * 30; i++) {
    V.setControls({ steer: 0, throttle: 1, brake: 0, ers: true, autoGearbox: true });
    V.step(1/60); dist += V.u / 60;
    const k = V.u * 3.6;
    if (!t100 && k >= 100) t100 = i / 60;
    if (!t200 && k >= 200) t200 = i / 60;
    if (!t300 && k >= 300) t300 = i / 60;
  }
  lines.push(`accel 0-100kph ${t100}s  0-200 ${t200}s  0-300 ${t300}s  top=${(V.u*3.6).toFixed(0)}kph gear=${V.gear} rpm=${V.rpm|0} heave=${V.heave.toFixed(3)} rideF=${V._rideFront.toFixed(4)} rideR=${V._rideRear.toFixed(4)}`);
  // --- braking from 300 kph ------------------------------------------------
  V.u = 83; V.v = 0; V.yawRate = 0; for (let i=0;i<4;i++) V.wheelOmega[i] = 83/0.36;
  let bd = 0, bt = 0, maxG = 0;
  for (let i = 0; i < 60 * 10 && V.u > 15; i++) {
    V.setControls({ steer: 0, throttle: 0, brake: 1, autoGearbox: true });
    V.step(1/60); bd += V.u/60; bt += 1/60; maxG = Math.max(maxG, -V.gLong);
  }
  lines.push(`brake 300->54kph: ${bd.toFixed(0)} m in ${bt.toFixed(2)} s, peak ${maxG.toFixed(2)} g, discs ${V.brakeTemp.map(x=>x|0)}`);
  return lines.join('\n');
}));
await b.close();
