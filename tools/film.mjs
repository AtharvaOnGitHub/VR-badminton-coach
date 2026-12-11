// Record the film to a video file, so there is nothing to perform.
//
// The brief allows clear subtitles instead of a voice, so the film carries its
// own text and plays itself. Playwright drives a real browser and captures it,
// which means the output is the film exactly as it renders.
import { chromium } from 'playwright';
import { rename, readdir, mkdir } from 'fs/promises';
import { join, dirname } from 'path';

const page_url = 'file://' + process.argv[2];
const outDir = process.argv[3];
await mkdir(outDir, { recursive: true });

const b = await chromium.launch();
const ctx = await b.newContext({
  viewport: { width: 1920, height: 1080 },
  recordVideo: { dir: outDir, size: { width: 1920, height: 1080 } },
});
const p = await ctx.newPage();
p.on('console', m => { if (/runtime/.test(m.text())) console.log('  ' + m.text()); });
await p.goto(page_url);
const runtime = await p.evaluate(() => window.__runtime);
console.log(`  recording ${runtime}s ...`);
await p.waitForFunction(() => document.body.dataset.done === '1',
                        null, { timeout: (runtime + 30) * 1000 });
await p.waitForTimeout(1500);
await ctx.close();
await b.close();

const files = (await readdir(outDir)).filter(f => f.endsWith('.webm'));
if (files.length) {
  const from = join(outDir, files.sort().at(-1));
  const to = join(outDir, 'shadow-a3.webm');
  if (from !== to) await rename(from, to);
  console.log(`  wrote ${to}`);
}
