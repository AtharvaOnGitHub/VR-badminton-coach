// Behaviour checks. Run: node tools/check.mjs   (static server on :4178)
import { chromium } from 'playwright';
import { frames, replay, replayFace } from './replay.mjs';
import { summarise } from '../src/takestats.js';
const URL = 'http://localhost:4178/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${x ? '  — ' + x : ''}`); c ? pass++ : fail++; };

// drive one rep: move to (dx,dz) steps, swing at `delay` with a given racket
const rep = (page, { delay, dx = 0, dz = 0, racket = null }) => page.evaluate(
  async ({ delay, dx, dz, racket }) => {
    const s = window.shadow.sim;
    s.startRep();
    for (let i = 0; i < Math.abs(dx); i++) s.step(Math.sign(dx), 0);
    for (let i = 0; i < Math.abs(dz); i++) s.step(0, Math.sign(dz));
    await new Promise(r => setTimeout(r, delay));
    s.swing(racket || { pitchDeg: -12, yawDeg: 0, power: 0.75, source: 'test' });
    await new Promise(r => setTimeout(r, 450));
    const r = s.reps.at(-1);
    return { outcome: r.outcome, kind: r.kind, ahead: r.ahead, dist: r.dist,
             reach: r.reach, reason: r.reason, pitch: r.pitchDeg, speed: r.speed,
             forcedUp: r.forcedUp, playerZ: s.player.z };
  }, { delay, dx, dz, racket });

const run = async () => {
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 1100, height: 700 } });
  page.on('pageerror', e => { console.log('  PAGE ERROR:', e.message); fail++; });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await sleep(400);
  await page.evaluate(() => window.shadow.sim.useFixedFeed(true));

  console.log('\n0. NOTHING RUNS UNTIL THE PLAYER STARTS');
  const before = await page.evaluate(() => ({
    lobby: !document.querySelector('#lobby').hidden,
    session: window.shadow.session,
    reps: window.shadow.sim.reps.length,
    feedDisabled: document.querySelector('#btn-feed').disabled,
    startDisabled: document.querySelector('#btn-start').disabled,
  }));
  console.log(`  on load: lobby ${before.lobby ? 'shown' : 'hidden'}, session ${before.session}, `
    + `${before.reps} reps, feed ${before.feedDisabled ? 'disabled' : 'enabled'}, `
    + `start ${before.startDisabled ? 'disabled' : 'enabled'}`);
  ok('the court waits in the lobby instead of feeding', before.lobby && !before.session);
  ok('start is refused until the phone has reported in', before.startDisabled);
  ok('the drill controls are dead before the session', before.feedDisabled);

  await sleep(1800);
  const idle = await page.evaluate(() => window.shadow.sim.reps.length);
  ok('no shuttle is fed at a player who has not started', idle === 0, `${idle} reps`);

  const after = await page.evaluate(async () => {
    window.shadow.startSession();
    await new Promise(r => setTimeout(r, 120));
    return { lobby: !document.querySelector('#lobby').hidden,
             session: window.shadow.session,
             state: window.shadow.sim.state,
             feedDisabled: document.querySelector('#btn-feed').disabled };
  });
  console.log(`  after start: lobby ${after.lobby ? 'shown' : 'hidden'}, session ${after.session}, `
    + `rep state "${after.state}"`);
  ok('starting clears the lobby and feeds the first shuttle',
     after.session && !after.lobby && after.state === 'incoming' && !after.feedDisabled);

  await page.evaluate(() => { window.shadow.stopSession(); window.shadow.sim.reps.length = 0; });
  const stopped = await page.evaluate(() => ({
    lobby: !document.querySelector('#lobby').hidden, session: window.shadow.session }));
  ok('stopping puts the lobby back', stopped.lobby && !stopped.session);

  console.log('\n1. SWINGING AT NOTHING IS A WHIFF');
  const early = await rep(page, { delay: 250 });
  const late = await rep(page, { delay: 1350, dz: 2 });   // backed off, swung early
  console.log(`  swung far too early      -> ${early.outcome} (${early.reason}, ${early.dist} m away)`);
  console.log(`  too far back to reach it -> ${late.outcome} (${late.reason ?? '-'}, ${late.dist} m away, reach ${late.reach})`);
  ok('a swing with the shuttle metres away is a whiff, not a shot', early.outcome === 'whiff');
  ok('standing out of reach is a whiff', late.outcome === 'whiff', `got ${late.outcome}`);

  console.log('\n2. THE COURT IS TWO-DIMENSIONAL');
  const side = await page.evaluate(() => {
    const s = window.shadow.sim; const a = s.player;
    s.step(1, 0); s.step(0, -1);
    const b2 = s.player;
    return { dx: +(b2.x - a.x).toFixed(2), dz: +(b2.z - a.z).toFixed(2) };
  });
  ok('stepping moves on both axes', side.dx !== 0 && side.dz !== 0, JSON.stringify(side));

  console.log('\n3. STANDING UNDER IT FORCES THE SHOT UP');
  const under  = await rep(page, { delay: 1560, dz: -1 });  // step towards the net
  const behind = await rep(page, { delay: 1500, dz: 0 });   // stay at base, behind it
  console.log(`  stepped forward (z=${under.playerZ.toFixed(2)})  ahead ${under.ahead} -> ${under.kind}, pitch ${under.pitch}, forcedUp ${under.forcedUp}`);
  console.log(`  stayed at base  (z=${behind.playerZ.toFixed(2)})  ahead ${behind.ahead} -> ${behind.kind}, pitch ${behind.pitch}, forcedUp ${behind.forcedUp}`);
  ok('being under the shuttle forces the launch upward', under.forcedUp > behind.forcedUp,
     `${under.forcedUp} vs ${behind.forcedUp}`);
  ok('only the player behind the shuttle can hit down', behind.pitch < under.pitch,
     `${behind.pitch}° vs ${under.pitch}°`);

  console.log('\n4. THE RACKET CHANGES THE SHOT');
  const shots = {};
  for (const [name, r] of Object.entries({
    smash: { pitchDeg: -22, yawDeg: 0, power: 0.95, source: 'test' },
    drive: { pitchDeg: 0,   yawDeg: 0, power: 0.8,  source: 'test' },
    clear: { pitchDeg: 34,  yawDeg: 0, power: 0.8,  source: 'test' },
    drop:  { pitchDeg: 14,  yawDeg: 0, power: 0.18, source: 'test' },
  })) {
    const r2 = await rep(page, { delay: 1520, racket: r });
    shots[name] = r2;
    console.log(`  face ${String(r.pitchDeg).padStart(4)}° power ${r.power} -> ${String(r2.kind).padEnd(11)} launch ${String(r2.pitch).padStart(6)}° at ${r2.speed} m/s`);
  }
  const kinds = new Set(Object.values(shots).map(s => s.kind));
  ok('different racket states produce different shots', kinds.size >= 3,
     [...kinds].join(', '));
  ok('a closed face and a fast swing is a smash', shots.smash.kind === 'smash');
  ok('an open face is not a smash', shots.clear.kind !== 'smash', shots.clear.kind);


  console.log('\n5. HANDEDNESS MIRRORS THE GEOMETRY');
  const across = await page.evaluate(async () => {
    const m = await import('/src/contact.js');
    const sh = { x: 0.7, y: 2.6, z: 4.8 };            // shuttle to the player's RIGHT
    const mk = (hand) => m.evaluateContact({ player: { x: 0, z: 5.5 }, shuttle: sh,
                                             remapFactor: 1.36, hand });
    return { right: mk('right').stretched, left: mk('left').stretched };
  });
  console.log(`  shuttle 0.7 m to the right -> stretch for a right-hander ${across.right}, left-hander ${across.left}`);
  ok('reaching across the body costs more than reaching to the racket side',
     across.left > across.right, `${across.left} vs ${across.right}`);

  console.log('\n6. THE GRIP MAKES THREE MOVEMENTS THREE DISTINCT ROTATIONS');
  // Calibration is one pose: racket out in front, level, pointing at the net. The
  // phone's top edge is the racket by definition and the accelerometer says which
  // way is down, and those two directions are the whole frame. From there the arm
  // movements are distinct rotations of the phone about its own axes.
  const grip = await page.evaluate(async () => {
    const m = await import('/src/racket.js');
    const r = o => ({ x: +o.x.toFixed(2), y: +o.y.toFixed(2), z: +o.z.toFixed(2) });
    // a quaternion of `deg` about a device axis, as [w,x,y,z]
    const about = (axis, deg) => {
      const h = deg * Math.PI / 360, s = Math.sin(h);
      return [Math.cos(h), axis[0]*s, axis[1]*s, axis[2]*s];
    };
    // calibration pose: racket out in front, level. The phone's x axis is then
    // straight down, which is what the accelerometer reports.
    const DOWN = [1, 0, 0];
    const read = (q, hand = 'right') => {
      const a = m.attitudeFromQuat(q, hand, undefined, undefined, DOWN);
      return { shaft: r(a.shaft), face: r(a.normal), pitch: +a.pitchDeg.toFixed(0) };
    };
    return {
      aim:       read([1, 0, 0, 0]),
      hang:      read(about([0, 0, 1], -90)),
      side90:    read(about([1, 0, 0], 90)),
      up:        read(about([0, 0, 1], 90)),
      roll90:    read(about([0, 1, 0], 90)),
      sideLeft:  read(about([1, 0, 0], 90), 'left'),
    };
  });
  console.log(`  at the calibration pose  shaft ${JSON.stringify(grip.aim.shaft)}  face ${JSON.stringify(grip.aim.face)}`);
  console.log(`  arm let down to hang     shaft ${JSON.stringify(grip.hang.shaft)}`);
  console.log(`  arm out to the side      shaft ${JSON.stringify(grip.side90.shaft)}`);
  console.log(`  arm overhead             shaft ${JSON.stringify(grip.up.shaft)}`);
  console.log(`  handle rolled 90°        shaft ${JSON.stringify(grip.roll90.shaft)}  face ${JSON.stringify(grip.roll90.face)}`);

  ok('the calibration pose points the racket at the net',
     grip.aim.shaft.z < -0.97, JSON.stringify(grip.aim.shaft));
  ok('letting the arm down hangs the racket',
     grip.hang.shaft.y < -0.97, JSON.stringify(grip.hang.shaft));
  ok('swinging the arm out to the side takes the head sideways, not up',
     grip.side90.shaft.x > 0.97 && Math.abs(grip.side90.shaft.y) < 0.05,
     JSON.stringify(grip.side90.shaft));
  ok('raising the arm overhead takes the head up',
     grip.up.shaft.y > 0.97, JSON.stringify(grip.up.shaft));
  ok('rolling the handle turns the face and leaves the head where it was',
     Math.abs(grip.roll90.shaft.z + 1) < 0.02 && Math.abs(grip.roll90.face.y) > 0.9,
     `shaft ${JSON.stringify(grip.roll90.shaft)} face ${JSON.stringify(grip.roll90.face)}`);
  ok('a left-hander is the mirror image',
     Math.abs(grip.sideLeft.shaft.x + grip.side90.shaft.x) < 1e-6,
     `${grip.sideLeft.shaft.x} vs ${grip.side90.shaft.x}`);

  console.log('\n7. THE SWING IS READ WHEN IT HAPPENED, NOT WHEN IT ARRIVED');
  const lagged  = await rep(page, { delay: 1600, racket: { pitchDeg: -12, yawDeg: 0, power: 0.8, source: 'test' } });
  const rewound = await rep(page, { delay: 1600, racket: { pitchDeg: -12, yawDeg: 0, power: 0.8, source: 'test', ageMs: 300 } });
  const manual  = await rep(page, { delay: 1300, racket: { pitchDeg: -12, yawDeg: 0, power: 0.8, source: 'test' } });
  console.log(`  swung at 1.60 s, no age     -> contact ${lagged.ahead} m ahead`);
  console.log(`  swung at 1.60 s, 300 ms old -> contact ${rewound.ahead} m ahead`);
  console.log(`  swung at 1.30 s, no age     -> contact ${manual.ahead} m ahead`);
  ok('a stale swing is rewound to when the stroke actually peaked',
     Math.abs(rewound.ahead - manual.ahead) < 0.25, `${rewound.ahead} vs ${manual.ahead}`);
  ok('and ignoring that age moves the contact point most of a metre',
     Math.abs(rewound.ahead - lagged.ahead) > 0.5, `${rewound.ahead} vs ${lagged.ahead}`);

  console.log('\n8. WHAT THE RECORDED TAKES SHOWED');
  // Two takes from a real phone on a real arm, kept because they are the evidence
  // for the grip. They were recorded with the OLD grip, top edge forward, which put
  // the racket at right angles to the forearm. Replayed under that old frame they
  // show why it had to change: a lateral raise rolls the face through most of a
  // half turn and barely moves the shaft, because the shaft lay along the very axis
  // the arm was turning about.
  const elevOf = s => Math.asin(Math.max(-1, Math.min(1, s[1]))) * 180 / Math.PI;
  const span = (path) => {
    const e = path.map(elevOf);
    return { lo: Math.min(...e), hi: Math.max(...e) };
  };
  const restSpan = span(replay(frames('tools/fixtures/real-rest.jsonl')));
  const latShaft = span(replay(frames('tools/fixtures/real-lateral-raise.jsonl')));
  const latFace  = span(replayFace(frames('tools/fixtures/real-lateral-raise.jsonl')));
  console.log(`  standing still          shaft elevation ${restSpan.lo.toFixed(0)} to ${restSpan.hi.toFixed(0)}°`);
  console.log(`  lateral raise, old grip shaft elevation ${latShaft.lo.toFixed(0)} to ${latShaft.hi.toFixed(0)}°`);
  console.log(`                          face  elevation ${latFace.lo.toFixed(0)} to ${latFace.hi.toFixed(0)}°  <- the arm went here`);
  ok('a still phone keeps the racket still',
     Math.abs(restSpan.hi) < 4 && Math.abs(restSpan.lo) < 4, JSON.stringify(restSpan));
  ok('the old grip put the whole lateral raise into the face, not the shaft',
     (latFace.hi - latFace.lo) > 150 && (latShaft.hi - latShaft.lo) < 80,
     `face ${(latFace.hi - latFace.lo).toFixed(0)}° vs shaft ${(latShaft.hi - latShaft.lo).toFixed(0)}°`);

  // The measure the evaluation turns on: how much of the turning reached the head
  // rather than the strings. It has to separate the two grips, or it is no use.
  const asSamples = (f) => {
    const sh = replay(frames(f)), fa = replayFace(frames(f)), fr = frames(f);
    return sh.map((s, i) => ({ t: fr[i].at, shaft: s, face: fa[i],
                               w: fr[i].msg.w || 0, g: null }));
  };
  const oldLat = summarise(asSamples('tools/fixtures/real-lateral-raise.jsonl'), 'shaft');
  console.log(`  old grip, lateral raise: swing ${oldLat.swingDeg}°, roll ${oldLat.rollDeg}°, `
            + `so ${(oldLat.swingShare * 100).toFixed(0)}% of the turning reached the head`);
  ok('the swing-share measure sees that failure', oldLat.swingShare < 0.45,
     `${(oldLat.swingShare * 100).toFixed(0)}%`);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  await b.close();
  process.exit(fail ? 1 : 0);
};
run().catch(e => { console.error(e); process.exit(1); });
