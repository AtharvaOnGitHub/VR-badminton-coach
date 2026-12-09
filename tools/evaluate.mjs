// Aggregate a bench run into the evaluation results.
//
//   node tools/evaluate.mjs            the takes in recordings/
//   node tools/evaluate.mjs --md       the same, as a markdown table for slides
//
// Every number comes from src/takestats.js, the same module the bench used live,
// so what is reported here is what was on screen while the movement was made.
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { frames, replay, replayFace } from './replay.mjs';
import { summarise } from '../src/takestats.js';

const DIR = 'recordings';
const f2 = x => (x === null || x === undefined || Number.isNaN(x)) ? '  —' : x.toFixed(2);
const pc = x => (x === null || x === undefined) ? '  —' : (x * 100).toFixed(0) + '%';

const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sd = a => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const pm = (a, dp = 2) => {
  if (!a.length) return '—';
  const m = mean(a), s = sd(a);
  return s === null ? m.toFixed(dp) : `${m.toFixed(dp)} ± ${s.toFixed(dp)}`;
};

/* ---------- the current run ---------- */
const reports = existsSync(DIR)
  ? readdirSync(DIR).filter(f => f.endsWith('.report.json')).sort()
  : [];

const groups = new Map();
for (const f of reports) {
  const s = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
  if (!s.ok) continue;
  const key = s.movement || f.replace(/^[\d T:-]+_\d+ /, '').replace(/ r\d+\.report\.json$/, '');
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(s);
}

/* ---------- the old-grip baseline, from the takes kept as fixtures ---------- */
function fixtureStats(file, track) {
  const fr = frames(file);
  const sh = replay(fr), fa = replayFace(fr);
  return summarise(sh.map((s, i) => ({ t: fr[i].at, shaft: s, face: fa[i],
                                       w: fr[i].msg.w || 0, g: null })), track);
}
const baseline = existsSync('tools/fixtures/real-lateral-raise.jsonl')
  ? fixtureStats('tools/fixtures/real-lateral-raise.jsonl', 'shaft') : null;

/* ---------- report ---------- */
const md = process.argv.includes('--md');

if (!groups.size) {
  console.log(`\n  No bench takes in ${DIR}/. Open the Test tab and press "Run the set".\n`);
} else {
  const rows = [...groups.entries()].map(([id, ss]) => ({
    id,
    n: ss.length,
    completed: ss.filter(s => s.completed).length,
    hz: ss.map(s => s.hz),
    ratio: ss.map(s => s.ratio).filter(x => typeof x === 'number'),
    share: ss.map(s => s.swingShare).filter(x => typeof x === 'number'),
    back: ss.map(s => s.returnedToStart).filter(x => typeof x === 'number'),
    peak: ss.map(s => s.gyroPeak).filter(x => typeof x === 'number'),
  }));

  if (md) {
    console.log('\n| Movement | n | Completed | Sample rate | Tracking ratio | Swing share | Return error |');
    console.log('|---|---|---|---|---|---|---|');
    for (const r of rows)
      console.log(`| ${r.id} | ${r.n} | ${r.completed}/${r.n} | ${pm(r.hz, 1)} Hz | `
        + `${pm(r.ratio)} | ${r.share.length ? pm(r.share.map(x => x * 100), 0) + '%' : '—'} | `
        + `${pm(r.back, 1)}° |`);
  } else {
    console.log(`\n  EVALUATION — ${reports.length} takes, ${groups.size} movements\n`);
    console.log('  movement         n  done   rate Hz      ratio      swing share   return err');
    console.log('  ' + '-'.repeat(76));
    for (const r of rows)
      console.log(`  ${r.id.padEnd(15)} ${String(r.n).padStart(2)}  ${r.completed}/${r.n}   `
        + `${pm(r.hz, 1).padStart(11)}  ${pm(r.ratio).padStart(11)}  `
        + `${(r.share.length ? pm(r.share.map(x => x * 100), 0) + '%' : '—').padStart(12)}  `
        + `${(pm(r.back, 1) + '°').padStart(11)}`);
  }

  const arm = rows.filter(r => /raise/.test(r.id)).flatMap(r => r.share);
  const wrist = rows.filter(r => /roll/.test(r.id)).flatMap(r => r.share);
  console.log('');
  if (arm.length) console.log(`  arm movements reach the head:   ${pc(mean(arm))} of the turning`);
  if (wrist.length) console.log(`  wrist roll stays in the strings: ${pc(1 - mean(wrist))} of the turning`);
}

if (baseline) {
  console.log(`\n  BASELINE — the same lateral raise under the first grip, recorded 25 Nov`);
  console.log(`  swing ${baseline.swingDeg}°, roll ${baseline.rollDeg}°, `
            + `so ${pc(baseline.swingShare)} of the turning reached the head`);
  console.log(`  The grip put the racket square to the forearm, so the arm movement had`);
  console.log(`  nowhere to go but into the strings. This is the comparison the run above`);
  console.log(`  is against.\n`);
}
