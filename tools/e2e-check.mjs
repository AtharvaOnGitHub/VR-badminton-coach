// The whole chain, with both real clients.
//
//   node tools/e2e-check.mjs <phone-web-build-dir>
//
// Every other suite fakes one end. The bench checks drive a raw WebSocket in
// place of the phone, so the phone app's own handling of those messages had
// never once been executed, and a fault in it could not be seen. This runs the
// real court page and the real phone app against the real relay, and drives them
// the way a person would.
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { existsSync, readdirSync, rmSync } from 'fs';

const WEB = process.argv[2];
const COURT = 4178, PHONE = 4188;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${x ? '  — ' + x : ''}`); c ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (existsSync('recordings')) rmSync('recordings', { recursive: true, force: true });
const relay = spawn('node', ['relay/server.mjs'], { stdio: 'ignore' });
const s1 = spawn('node', ['tools/serve.mjs', String(COURT), '.'], { stdio: 'ignore' });
const s2 = spawn('node', ['tools/serve.mjs', String(PHONE), WEB], { stdio: 'ignore' });
await sleep(1400);

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1200, height: 820 } });
const errs = [];

// the phone, as a real app
const phone = await ctx.newPage();
phone.on('pageerror', e => errs.push('phone: ' + e.message));
await phone.setViewportSize({ width: 400, height: 860 });
await phone.goto(`http://localhost:${PHONE}/`, { waitUntil: 'networkidle' });

// the court, in a browser with no Fullscreen API, which is what broke it before
const court = await ctx.newPage();
court.on('pageerror', e => errs.push('court: ' + e.message));
await court.addInitScript(() => {
  delete Element.prototype.requestFullscreen;
  delete Element.prototype.webkitRequestFullscreen;
});
await court.goto(`http://localhost:${COURT}/`, { waitUntil: 'networkidle' });
await sleep(1200);

const sees = async (p, text) => (await p.getByText(text, { exact: false }).count()) > 0;
const tapPhone = async (text) => {
  await phone.getByText(text, { exact: true }).last().click();
  await sleep(400);
};

console.log('\nEND TO END: real court, real phone app, real relay');
ok('the phone app is up', await sees(phone, 'Connect to the court'), errs.join(' / '));
ok('the court is up', await sees(court, 'Before the first shuttle'));

await phone.locator('input').first().fill('127.0.0.1');
await tapPhone('Connect');
await sleep(1400);
ok('the phone connects and moves on', await sees(phone, 'Which hand?'),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 100));
ok('the court sees a racket',
   await court.evaluate(() => document.querySelector('#racket-chip').textContent.trim()) === 'racket live',
   await court.evaluate(() => document.querySelector('#racket-chip').textContent));

await tapPhone('Right');

// THE THING THAT KEPT FAILING: open the tab, and the phone must change by itself
await court.click('[data-view="test"]');
await sleep(1500);
const phoneBody = (await phone.locator('body').innerText()).replace(/\n/g, ' | ');
ok('opening the Test tab moves the PHONE onto the bench',
   await sees(phone, 'Wrist roll') && await sees(phone, 'Start'),
   phoneBody.slice(0, 130));
ok('the court lays the movement out large',
   (await court.textContent('.bt-name')) === 'Wrist roll',
   await court.textContent('.bt-name'));

await tapPhone('Start');
await sleep(900);
ok('pressing Start on the phone counts in on the court',
   ['3', '2'].includes((await court.textContent('#t-count')).trim()),
   await court.textContent('#t-count'));
ok('and the phone shows the count', /^[123]$/.test((await phone.textContent('body')).match(/\b[123]\b/)?.[0] || ''),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 80));

await sleep(3000);
ok('then the court records', /Recording/i.test(await court.textContent('.bt-press')),
   await court.textContent('.bt-press'));
ok('and the phone offers Stop', await sees(phone, 'Stop'),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 80));

await sleep(1200);
await tapPhone('Stop');
await sleep(1200);
ok('stopping saves a take',
   existsSync('recordings') && readdirSync('recordings').some(f => f.endsWith('.jsonl')),
   existsSync('recordings') ? readdirSync('recordings').join(' ') : 'none');
ok('and the phone is offered the next repetition', await sees(phone, 'Start'),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 90));

await court.click('[data-view="play"]');
await sleep(1000);
ok('leaving the tab puts the phone back', !(await sees(phone, 'Wrist roll')),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 90));

ok('no runtime errors in either client', errs.length === 0, errs.join(' / '));

console.log(`\n${pass} passed, ${fail} failed\n`);
await b.close(); relay.kill(); s1.kill(); s2.kill();
process.exit(fail ? 1 : 0);
