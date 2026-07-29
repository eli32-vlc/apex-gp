import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const HOME = process.env.HOME;
const EX = [`${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,`${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p=>existsSync(p));
const b = await chromium.launch({ executablePath: EX, headless: true, args:['--use-angle=metal','--mute-audio'] });
const p = await b.newPage({ viewport:{width:640,height:360} });
await p.goto('http://localhost:5208', { waitUntil:'load', timeout:120000 });
await p.waitForFunction(() => window.__APEX__?.ready === true, null, { timeout:120000 });
console.log(JSON.stringify(await p.evaluate(() => {
  const eng = window.__APEX__.engine;
  const pr = eng.field.profile;
  const nan = [...pr].filter(x => !Number.isFinite(x)).length;
  const V = eng.field.cars[0].vehicle;
  // Re-run the profile solver by hand to find where it goes non-finite.
  const c = eng.circuit; const n = c.samples.length;
  const pts = c.samples.map(sm => ({x: sm.position.x + sm.right.x*sm.racing, z: sm.position.z + sm.right.z*sm.racing}));
  const kap = new Float32Array(n);
  for (let i=0;i<n;i++){ const a=pts[(i-1+n)%n],b2=pts[i],cc=pts[(i+1)%n];
    const ab=Math.hypot(a.x-b2.x,a.z-b2.z), bc=Math.hypot(b2.x-cc.x,b2.z-cc.z), ca=Math.hypot(cc.x-a.x,cc.z-a.z);
    const area=Math.abs((b2.x-a.x)*(cc.z-a.z)-(cc.x-a.x)*(b2.z-a.z))*0.5;
    kap[i]= area<1e-6?0:(4*area)/(ab*bc*ca); }
  const kNaN=[...kap].filter(x=>!Number.isFinite(x)).length;
  let firstBad=null;
  for(let i=0;i<n && !firstBad;i++){ const k=Math.max(kap[i],1e-5); let v=30; const tr=[];
    for(let it=0;it<24;it++){ const lim=V.corneringLimit(v); v=Math.sqrt(lim/k); v=Math.min(v,95); tr.push(+lim.toFixed(2)+'/'+ (Number.isFinite(v)?v.toFixed(2):'NaN'));
      if(!Number.isFinite(v)){ firstBad={i,k,tr}; break; } } }
  return {
    profileNaN: nan, profileLen: pr.length,
    profileMin: Math.min(...pr), profileMax: Math.max(...pr),
    cl: [10,20,40,60,80,95].map(v => +V.corneringLimit(v).toFixed(2)),
    fmf: V.frontMassFraction, af: V.af, ar: V.ar,
    kNaN, firstBad,
  };
}), null, 2));
await b.close();
