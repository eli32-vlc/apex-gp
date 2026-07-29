import { chromium } from 'playwright-core';
const HOME = process.env.HOME;
const { existsSync } = await import('node:fs');
const EXECUTABLES = [
  `${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  `${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const browser = await chromium.launch({ executablePath: EXECUTABLES.find((p) => existsSync(p)), headless: true, args: ['--use-angle=metal', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
await page.goto(process.argv[2] ?? 'http://localhost:5208', { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => window.__APEX__ && window.__APEX__.ready === true, null, { timeout: 120000 });
const out = await page.evaluate(async () => {
  const eng = window.__APEX__.engine;
  window.__APEX__.pause();
  const c = eng.circuit;
  eng.field.cars.forEach((car, i) => {
    const s = c.wrapS(i * -12);
    car.vehicle.reset({ s, lateral: c.racingLineOffset(s), speed: 40 });
  });
  const check = (v) => {
    const bad = ['u', 'v', 'yaw', 'yawRate', 'trackS', 'trackLateral', 'heave', 'pitchBody', 'rollBody', 'rpm']
      .filter((k) => !Number.isFinite(v[k]));
    const badArr = ['wheelLoad', 'wheelOmega', 'slipRatio', 'tanAlpha', 'wheelZ', 'suspension', 'tyreTemp']
      .filter((k) => v[k].some((x) => !Number.isFinite(x)));
    return bad.length || badArr.length ? { bad, badArr } : null;
  };
  const snap = (v) => ({
    u: v.u, vv: v.v, yaw: v.yaw, yawRate: v.yawRate, trackS: v.trackS, lat: v.trackLateral,
    heave: v.heave, pitch: v.pitchBody, roll: v.rollBody, rpm: v.rpm, gear: v.gear,
    pos: [v.position.x, v.position.y, v.position.z],
    wheelLoad: [...v.wheelLoad], wheelOmega: [...v.wheelOmega], wheelZ: [...v.wheelZ],
    slipRatio: [...v.slipRatio], tanAlpha: [...v.tanAlpha], susp: [...v.suspension],
    ctl: { ...v.controls },
  });
  // Trap the first non-finite value produced by any internal stage.
  const V = Object.getPrototypeOf(eng.field.cars[0].vehicle);
  const hits = [];
  for (const name of ['_aero', '_vertical', '_powertrain', '_brakes', '_differential', '_stability', '_surfaceAt']) {
    const orig = V[name];
    V[name] = function patched(...args) {
      const r = orig.apply(this, args);
      const bad = typeof r === 'number' ? !Number.isFinite(r)
        : Array.isArray(r) ? r.some((x) => !Number.isFinite(x))
          : (r && typeof r === 'object') ? Object.values(r).some((x) => typeof x === 'number' && !Number.isFinite(x)) : false;
      if (bad && hits.length < 2) hits.push({ stage: name, args: args.map((a) => (typeof a === 'number' ? a : '?')), out: JSON.stringify(r),
        ctx: { pedal: this.controls.brake, brakeTemp: [...this.brakeTemp], absRel: [...this._absRelease], ers: this.ers,
               lapH: this.ersLapHarvested, speed: this.speed, omega: [...this.wheelOmega], slip: [...this.slipRatio],
               bias: this.cfg.brakeBias, btf: this.cfg.brakeTorqueFront, btr: this.cfg.brakeTorqueRear,
               absAssist: this.cfg.assists.abs, hw: this._halfWidth } });
      return r;
    };
  }
  let prev = eng.field.cars.map((x) => snap(x.vehicle));
  for (let i = 0; i < 1200; i++) {
    eng.step(1 / 60);
    for (let k = 0; k < eng.field.cars.length; k++) {
      const v = eng.field.cars[k].vehicle;
      const bad = check(v);
      if (bad) return { step: i, car: k, ...bad, hits, before: prev[k], after: snap(v) };
    }
    prev = eng.field.cars.map((x) => snap(x.vehicle));
  }
  const P = eng.field.cars[0].vehicle;
  return { ok: true, spd: P.speedKph, lat: eng.field.cars.map((x) => +x.vehicle.trackLateral.toFixed(1)) };
});
console.log(JSON.stringify(out, null, 2));
await browser.close();
