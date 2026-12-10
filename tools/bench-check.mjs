// Drives the test bench through its waypoints with a fake phone on the real relay.
//
// This proves the gating works end to end: waypoints clear in order, each movement
// records on its own, and the set advances without anyone pressing anything.
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { readdirSync, existsSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${x ? '  — ' + x : ''}`); c ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// court direction -> the device-frame vector that maps onto it. At the calibration
// pose the phone's x axis is straight down, its y is forward and its z is to the
// racket side, so court = (v.z, -v.x, -v.y) for a right-hander.
const fromCourt = ([x, y, z]) => [-y, -z, x];
// shortest rotation taking `a` onto `b`, as [w,x,y,z]
const between = (a, b) => {
  const d = a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
  if (d > 0.99999) return [1, 0, 0, 0];
  if (d < -0.99999) return [0, 1, 0, 0];
  const c = [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
  const q = [1 + d, c[0], c[1], c[2]];
  const n = Math.hypot(...q);
  return q.map(v => v / n);
};
const qForShaft = dir => between([0, 1, 0], fromCourt(dir));
const qForFace  = dir => between([0, 0, 1], fromCourt(dir));

if (existsSync('recordings')) rmSync('recordings', { recursive: true, force: true });

const phone = new WebSocket('ws://127.0.0.1:4179');
await new Promise(r => phone.on('open', r));
phone.send(JSON.stringify({ hello: 'racket' }));

/* A fake arm. It moves between poses over time rather than teleporting, and
   reports the angular speed that movement implies, because a bench that is
   measuring whether the racket matches the gyroscope cannot be tested with a
   driver whose gyroscope says nothing is happening. */
let q = [1, 0, 0, 0], target = [1, 0, 0, 0], w = 0;
const HZ = 50, MOVE_MS = 420;
const qdot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3];
const nlerp = (a, b, s) => {
  if (qdot(a, b) < 0) b = b.map(v => -v);
  const o = a.map((v, i) => v + (b[i] - v) * s);
  const n = Math.hypot(...o);
  return o.map(v => v / n);
};
const qAngle = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(qdot(a, b))));

let moveLeft = 0;
const stream = setInterval(() => {
  if (moveLeft > 0) {
    const s = Math.min(1, (1000 / HZ) / moveLeft);
    const next = nlerp(q, target, s);
    w = qAngle(q, next) * HZ;                   // rad/s this step implies
    q = next;
    moveLeft -= 1000 / HZ;
  } else { q = target; w = 0; }
  phone.send(JSON.stringify({
    type: 'frame', t: Date.now(), q, w,
    rate: { x: 0, y: 0, z: w }, acc: { x: 0, y: 0, z: 0 },
    accG: { x: -9.81, y: 0, z: 0 },
  }));
}, 1000 / HZ);
const moveTo = (to) => { target = to; moveLeft = MOVE_MS; };
globalThis.moveTo = moveTo;

const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1280, height: 860 } });
/* Run the whole bench with no Fullscreen API at all.
 *
 * This is not hypothetical. A `requestFullscreen?.().catch()` on a browser
 * without the method threw and killed the bench before it had told the phone
 * anything, and the suite missed it because Chromium has the method. The
 * environment that broke is now the environment the checks run in. */
await page.addInitScript(() => {
  delete Element.prototype.requestFullscreen;
  delete Element.prototype.webkitRequestFullscreen;
  delete Document.prototype.exitFullscreen;
});
const errs = [];
page.on('pageerror', e => errs.push(e.message));
await page.goto('http://localhost:4178/?reps=1', { waitUntil: 'networkidle' });
await sleep(600);
phone.send(JSON.stringify({ type: 'hand', hand: 'right' }));
// calibration: racket out in front and level, so gravity reads down the phone's x
phone.send(JSON.stringify({ type: 'calibration', down: [1, 0, 0] }));
await sleep(500);

console.log('\nTEST BENCH');

// what the court tells the phone, so the phone's own screen can be checked
const benchSays = [];
phone.on('message', (raw) => {
  try { const m = JSON.parse(raw); if (m.type === 'bench') benchSays.push(m); } catch {}
});
const go = () => phone.send(JSON.stringify({ type: 'bench-go' }));
const last = () => benchSays.at(-1) || {};

await page.click('[data-view="test"]');
await sleep(500);
ok('the bench opens on the same court as the drill',
   await page.evaluate(() => !document.querySelector('#stagewrap').hidden
     && !document.querySelector('#test').hidden));
// opening the tab is enough: the phone must leave the drill behind by itself
ok('opening the tab tells the phone at once, with no browser full screen',
   last().state === 'armed', JSON.stringify(last()).slice(0, 90));

// and a stray press of the drill's own start must not feed shuttles here
phone.send(JSON.stringify({ type: 'session', on: true }));
await sleep(400);
ok('the bench owns the phone: a session press feeds nothing',
   await page.evaluate(() => window.shadow.session === false
     && window.shadow.sim.reps.length === 0));

const TESTS = await page.evaluate(async () => {
  const m = await import('/src/testbench.js');
  return m.TESTS.map(t => ({ id: t.id, name: t.name }));
});
ok('four movements are defined', TESTS.length === 4, String(TESTS.length));

await page.click('#t-start');
await sleep(500);
ok('begin still works without the Fullscreen API',
   last().state === 'armed' && last().name === TESTS[0].name,
   JSON.stringify(last()).slice(0, 110));
ok('the court lays the movement out large',
   (await page.textContent('.bt-name')) === TESTS[0].name
   && !(await page.locator('#t-big').isHidden()),
   await page.textContent('.bt-name'));

for (const t of TESTS) {
  benchSays.length = 0;
  go();                                   // press: counts in
  await sleep(700);
  ok(`${t.id}: pressing counts in`, last().state === 'counting' && last().count === 3,
     JSON.stringify(last()).slice(0, 80));
  const shown = await page.textContent('#t-count');
  ok(`${t.id}: the count is on the court too`, ['3', '2'].includes(shown.trim()), shown);

  await sleep(3200);
  ok(`${t.id}: then it records`, last().state === 'recording', last().state);
  const rec = await page.textContent('.bt-press');
  ok(`${t.id}: and says so`, /Recording/i.test(rec), rec.slice(0, 50));

  // move a little, so the take has something in it
  for (const d of [[0, -1, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0]]) {
    moveTo(qForShaft(d)); await sleep(420);
  }
  go();                                   // press: stops and saves
  await sleep(900);
  ok(`${t.id}: pressing again stops it`,
     ['armed', 'finished'].includes(last().state), last().state);
}

ok('the set reports itself finished', last().state === 'finished', last().state);

const takes = existsSync('recordings') ? readdirSync('recordings').filter(f => f.endsWith('.jsonl')) : [];
console.log('  takes written: ' + (takes.join(', ') || 'none'));
ok('each movement recorded on its own', takes.length === 4, String(takes.length));
ok('takes are named after the movement',
   TESTS.every(t => takes.some(f => f.includes(t.id))), takes.join(' '));

const shownRows = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('#t-res-body tr')];
  return { hidden: document.querySelector('#t-res').hidden, n: rows.length,
           ratios: rows.map(r => r.children[2]?.textContent) };
});
ok('the verdict is on the page when the set ends',
   !shownRows.hidden && shownRows.n === 4, JSON.stringify(shownRows));

const saved = readdirSync('recordings');
const reps = saved.filter(f => f.endsWith('.report.json'));
ok('a report is saved beside every take', reps.length === 4, reps.length + ' of 4');
ok('a one-line summary is appended', saved.includes('summary.txt'), saved.join(' '));
if (reps.length) {
  const s = JSON.parse(readFileSync(join('recordings', reps[0]), 'utf8'));
  ok('the saved report carries the numbers, not just raw frames',
     s.ok && typeof s.ratio === 'number' && Array.isArray(s.verdict) && Array.isArray(s.trace),
     JSON.stringify(Object.keys(s)).slice(0, 80));
}

await page.click('[data-view="play"]');
await sleep(400);
ok('leaving the tab tells the phone the bench is over',
   last().state === 'off', last().state);

ok('no runtime errors', errs.length === 0, errs.join(' / '));

console.log(`\n${pass} passed, ${fail} failed\n`);
clearInterval(stream); phone.close(); await b.close();
process.exit(fail ? 1 : 0);
