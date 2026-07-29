import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
const HOME = process.env.HOME;
const EX = [
  `${HOME}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  `${HOME}/Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
].find((p) => existsSync(p));
const url = process.argv[2];
const shots = process.argv.slice(3);
const browser = await chromium.launch({ executablePath: EX, headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
page.on('console', (m) => console.log(m.text()));
page.on('pageerror', (e) => console.log('ERR ' + e.message));
await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction(() => window.__APEX__ && window.__APEX__.ready === true, null, { timeout: 60000 });
for (const s of shots) {
  console.log('== ' + s);
  await page.evaluate(async (sh) => { await window.__APEX__.capture(sh, 0); window.__APEX__.renderFrame(0); }, s);
}
await browser.close();
