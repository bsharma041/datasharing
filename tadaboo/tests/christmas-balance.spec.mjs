// Balance check for Santa's Sleigh Run: a scripted "move toward the nearest gift" bot (it never dodges) plays each
// level on 20 seeds with the game's own engine, stepped at 60 fps without waiting for real time.
// Bounds (retuned harder after owner play-test): L1 ≥ 90%, L2 40–85%, L3 15–45%.
// Run: PLAYWRIGHT_MODULE=<path to playwright-core> node --test tests/christmas-balance.spec.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, skipReason as skip, serve, WORKER } from './christmas-helpers.mjs';

if (skip) console.error('\n!!!!!!!! christmas-balance.spec.mjs SKIPPED: ' + skip + ' — the game balance runs did NOT happen !!!!!!!!\n');

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const { server, base } = skip ? {} : await serve();
let browser, page;

async function runs(level, viewport) {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const ctx = await browser.newContext({ viewport });
  page = await ctx.newPage();
  await page.route(WORKER + '/**', (r) => r.fulfill({ json: { open: true, left: { 1: 150, 2: 80, 3: 40 } } }));
  await page.goto(`${base}christmas?test=1&now=2026-12-22T12:00:00%2B05:30`);
  await page.locator('[data-play="1"]').click();                // shows the stage so the canvas has its real size
  const out = await page.evaluate(({ level, seeds }) => {
    window.__sleigh.game().destroy();
    const canvas = document.getElementById('game');
    return seeds.map((seed) => {
      let res = null;
      const g = window.SleighGame.create(canvas, window.SleighGame.LEVEL_CFG[level], { seed, manual: true, onEnd: (r) => { res = r; } });
      g.start();
      for (let i = 0; i < 60 * 70 && !res; i++) {
        const s = g.state();
        let best = null, bd = Infinity;
        for (const gf of s.gifts) {
          if (gf.x < s.sleigh.x - 12) continue;
          const d = Math.hypot(gf.x - s.sleigh.x, gf.y - s.sleigh.y);
          if (d < bd) { bd = d; best = gf; }
        }
        if (best) g.setTarget(best.y);
        g.step(1 / 60);
      }
      g.destroy();
      return { seed, won: res.won, ms: res.ms, caught: res.caught, reason: res.reason, s: Math.round(res.ms / 100) / 10 };
    });
  }, { level, seeds: SEEDS });
  await ctx.close();
  return out;
}
const rate = (r) => r.filter((x) => x.won).length / r.length;
const line = (level, vp, r) => console.log(`L${level} @${vp.width}x${vp.height}: cleared ${r.filter((x) => x.won).length}/${r.length} ` +
  `[win ms ${r.filter((x) => x.won).map((x) => Math.round(x.ms)).sort((a,b)=>a-b)[0]}] (caught ${r.map((x) => x.caught).join(',')}; ${r.filter((x) => !x.won).map((x) => x.reason).join(',') || 'no losses'})`);

test.after(async () => { await browser?.close(); server?.close(); });

for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 812 }]) {
  test(`level 1 at ${vp.width}x${vp.height}: bot clears it in ≥ 90% of 20 seeded runs`, { skip }, async () => {
    const r = await runs(1, vp); line(1, vp, r);
    assert.ok(rate(r) >= 0.9, `cleared ${rate(r) * 100}%`);
  });
  test(`level 2 at ${vp.width}x${vp.height}: 40–85% of 20 seeded runs`, { skip }, async () => {
    const r = await runs(2, vp); line(2, vp, r);
    assert.ok(rate(r) >= 0.4 && rate(r) <= 0.85, `cleared ${rate(r) * 100}%`);
  });
  test(`level 3 at ${vp.width}x${vp.height}: bot clears it in 15–45% of 20 seeded runs`, { skip }, async () => {
    const r = await runs(3, vp); line(3, vp, r);
    assert.ok(rate(r) >= 0.15 && rate(r) <= 0.45, `cleared ${rate(r) * 100}%`);
  });
}
