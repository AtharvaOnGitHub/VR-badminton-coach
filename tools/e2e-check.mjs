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
import { existsSync, readdirSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';

const WEB = process.argv[2];
// --full drives all four movements at three repetitions, the way a real session
// runs. Without it the set runs once through each, which is quicker to check.
const FULL = process.argv.includes('--full');
const REPS = FULL ? 3 : 1;
const COURT = 4178, PHONE = 4188;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${x ? '  — ' + x : ''}`); c ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (existsSync('recordings')) rmSync('recordings', { recursive: true, force: true });
const relay = spawn('node', ['relay/server.mjs'], { stdio: 'ignore' });
/* A real arm, on a loop.
 *
 * The phone app in a browser has no motion sensor, so on its own it drives the
 * buttons and sends nothing to measure, and every take comes out empty. A
 * recorded take replayed into the relay alongside it supplies the movement, so
 * the court is fed by one real client while being driven by another. That is
 * what makes this a test of the whole pipeline rather than of its plumbing. */
const arm = spawn('node',
  ['tools/replay-phone.mjs', 'tools/fixtures/real-lateral-raise.jsonl', '1', '--loop'],
  { stdio: 'ignore' });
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
await court.goto(`http://localhost:${COURT}/?reps=${REPS}`, { waitUntil: 'networkidle' });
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

/* The panel has to be SEEN, not merely present.
 *
 * An unversioned stylesheet once left this element in the page with none of its
 * rules, so it rendered as unstyled dark text on a dark court: present in the
 * DOM, invisible to the player, and indistinguishable from a panel that had
 * never been drawn. Markup alone is not the thing being checked. */
const look = await court.evaluate(() => {
  const el = document.querySelector('.bt-name');
  const box = document.querySelector('.bigtest');
  const cs = getComputedStyle(el), bs = getComputedStyle(box);
  const r = el.getBoundingClientRect();
  return { size: parseFloat(cs.fontSize), colour: cs.color, bg: bs.backgroundImage,
           pos: bs.position, w: r.width, h: r.height,
           onTop: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== null };
});
ok('the movement name is actually large on screen', look.size >= 28, look.size + 'px');
ok('it is light text, not the page default', /255|2[0-5]\d/.test(look.colour), look.colour);
ok('the panel covers the court rather than sitting in the flow',
   look.pos === 'absolute' && look.w > 300 && look.h > 20,
   JSON.stringify({ pos: look.pos, w: Math.round(look.w), h: Math.round(look.h) }));
ok('the stylesheet reached the page at all', look.bg !== 'none', look.bg.slice(0, 40));

const MOVES = ['Wrist roll', 'Lateral raise', 'Front raise', 'Wrist yaw'];
let takesExpected = 0;

for (const move of MOVES) {
  for (let k = 1; k <= REPS; k++) {
    const tag = `${move} r${k}`;
    ok(`${tag}: the phone is on the right movement`, await sees(phone, move),
       (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 70));

    await tapPhone('Start');
    await sleep(900);
    ok(`${tag}: pressing Start counts in on the court`,
       ['3', '2'].includes((await court.textContent('#t-count')).trim()),
       await court.textContent('#t-count'));

    await sleep(2900);
    ok(`${tag}: then the court records`,
       /Recording/i.test(await court.textContent('.bt-press')),
       await court.textContent('.bt-press'));
    ok(`${tag}: and the phone offers Stop`, await sees(phone, 'Stop'));

    await sleep(1400);                       // a take with something in it
    await tapPhone('Stop');
    await sleep(1100);
    takesExpected += 1;
    const n = existsSync('recordings')
      ? readdirSync('recordings').filter(f => f.endsWith('.jsonl')).length : 0;
    ok(`${tag}: the take is on disk`, n === takesExpected, `${n} of ${takesExpected}`);
  }
}

// progress has to be legible from the court, not only from the phone
const prog = await court.evaluate(() => ({
  marks: document.querySelectorAll('#t-prog .pg').length,
  done: document.querySelectorAll('#t-prog .pg-done').length,
  press: document.querySelector('#t-press').textContent,
}));
ok('the court shows every take in the set as a mark',
   prog.marks === 4 * REPS, `${prog.marks} marks for ${4 * REPS} takes`);
ok('and marks the ones already recorded', prog.done === takesExpected,
   `${prog.done} of ${takesExpected}`);

ok('the phone says the set is finished', await sees(phone, 'Finished'),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 80));
const reports = readdirSync('recordings').filter(f => f.endsWith('.report.json'));
ok('a report was saved for every take', reports.length === takesExpected,
   `${reports.length} of ${takesExpected}`);
ok('every movement is represented',
   ['wrist-roll', 'lateral-raise', 'front-raise', 'wrist-yaw']
     .every(id => reports.some(f => f.includes(id))), reports.length + ' reports');

// and the takes have to contain measurements, not just exist
const withNumbers = reports.filter(f => {
  const s = JSON.parse(readFileSync(join('recordings', f), 'utf8'));
  return s.ok && s.samples > 20 && typeof s.hz === 'number';
});
ok('the takes hold real measurements, not empty files',
   withNumbers.length === reports.length, `${withNumbers.length} of ${reports.length}`);
const one = JSON.parse(readFileSync(join('recordings', reports[0]), 'utf8'));
console.log(`  a take: ${one.samples} samples at ${one.hz} Hz, `
          + `ratio ${one.ratio}, swing share ${one.swingShare}`);

await court.click('[data-view="play"]');
await sleep(1000);
ok('leaving the tab puts the phone back', !(await sees(phone, 'Wrist roll')),
   (await phone.locator('body').innerText()).replace(/\n/g, ' | ').slice(0, 90));

ok('no runtime errors in either client', errs.length === 0, errs.join(' / '));

console.log(`\n${pass} passed, ${fail} failed\n`);
await b.close(); relay.kill(); arm.kill(); s1.kill(); s2.kill();
process.exit(fail ? 1 : 0);
