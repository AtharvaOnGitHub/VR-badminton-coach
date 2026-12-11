// The test bench.
//
// Four movements run back to back in the same court, with the same phone and the
// same calibration the drill uses. There is nothing to press while moving: each
// movement starts its own recording, gates on waypoints the player steers the
// racket through, and stops the recording when the last one is cleared.
//
// The PHONE drives it. The player is standing in the middle of the room with the
// phone in their hand, so every control that matters is under their thumb: one
// press counts in and starts recording, the next stops it and offers the following
// movement. The court is a display.
//
// An earlier version gated on waypoints, which the player had to chase while also
// trying to perform the movement cleanly. That tested their aim, not the racket.
// The rings are still drawn, but only as a picture of where the movement goes.

import { summarise, oneLine } from './takestats.js';
import { logger } from './log.js';

const log = logger('bench');

const COUNT_IN = 3;    // seconds between pressing go and the recording starting
const GAP = 1200;      // ms before the next movement is offered
// Repetitions of each movement, so one run gives a spread rather than a reading.
// The behaviour checks drive the bench with ?reps=1, because they are testing the
// gating rather than gathering evidence.
const REPS = Math.max(1, Math.min(10,
  Number(new URLSearchParams(location.search).get('reps')) || 3));

const U = (x, y, z) => { const n = Math.hypot(x, y, z) || 1; return [x/n, y/n, z/n]; };

/* Court axes: +x to the player's racket side, +y up, -z towards the net.
   At the rest pose the shaft points (0,0,-1) and the strings face (-1,0,0).
   Everything is written for a right-hander and mirrored in x for a left-hander. */
export const TESTS = [
  {
    id: 'wrist-roll',
    name: 'Wrist roll',
    say: 'Hold the racket out in front, level, as you did for calibration. Now roll '
       + 'your wrist so the strings turn to face up, back to flat, then down, then '
       + 'flat again. The head stays put: the ring rides on it and shows the angle.',
    track: 'face',
    hold: 'shaft',                       // what should NOT move
    points: [
      { label: 'strings up',   dir: U(0, 1, 0) },
      { label: 'back to flat', dir: U(1, 0, 0) },
      { label: 'strings down', dir: U(0, -1, 0) },
      { label: 'flat again',   dir: U(1, 0, 0) },
    ],
  },
  {
    id: 'lateral-raise',
    name: 'Lateral raise',
    say: 'Wrist locked to the arm. Let the arm hang, then raise it out to your racket '
       + 'side until level, carry on up overhead, and let it fall back down.',
    track: 'shaft',
    points: [
      { label: 'hanging',                dir: U(0, -1, 0) },
      { label: 'out to the side, level', dir: U(1, 0, 0) },
      { label: 'overhead',               dir: U(0, 1, 0) },
      { label: 'hanging again',          dir: U(0, -1, 0) },
    ],
  },
  {
    id: 'front-raise',
    name: 'Front raise',
    say: 'Wrist locked to the arm. Let the arm hang, then raise it straight out in '
       + 'front until level, carry on up overhead, and let it fall back down.',
    track: 'shaft',
    points: [
      { label: 'hanging',             dir: U(0, -1, 0) },
      { label: 'out in front, level', dir: U(0, 0, -1) },
      { label: 'overhead',            dir: U(0, 1, 0) },
      { label: 'hanging again',       dir: U(0, -1, 0) },
    ],
  },
  {
    id: 'wrist-yaw',
    name: 'Wrist yaw',
    say: 'Arm still, racket out in front and level. Swing the head left and right '
       + 'from the wrist alone, keeping it level.',
    track: 'shaft',
    points: [
      { label: 'head left',  dir: U(-0.7, 0, -0.7) },
      { label: 'middle',     dir: U(0, 0, -1) },
      { label: 'head right', dir: U(0.7, 0, -0.7) },
      { label: 'middle',     dir: U(0, 0, -1) },
    ],
  },
];


export function createBench({ sim, racket, $ }) {
  /* idle -> armed -> counting -> recording -> armed(next) -> ... -> finished */
  let phase = 'idle';
  const isRunning = () => phase !== 'idle' && phase !== 'finished';
  let ti = 0, k = 0;          // movement index, repetition index
  let run = null;             // { samples, file, t0 }
  let countLeft = 0, countTimer = null;
  let raf = 0;
  const results = [];

  const el = {
    start: $('#t-start'), stop: $('#t-stop'), name: $('#t-name'), say: $('#t-say'),
    dots: $('#t-dots'), live: $('#t-live'), list: $('#t-list'), done: $('#t-done'),
    now: $('#t-now'), res: $('#t-res'), resBody: $('#t-res-body'), big: $('#t-big'),
    count: $('#t-count'), press: $('#t-press'), diag: $('#t-diag'),
    prog: $('#t-prog'),
  };
  el.list.innerHTML = TESTS.map(t => `<li id="tl-${t.id}">${t.name}</li>`).join('');

  /* ---------- telling the phone, and the court, where we are ---------- */
  function announce() {
    const t = TESTS[ti];
    log.info('announce', { phase, movement: t?.id, rep: k + 1, count: countLeft,
                           phone: racket.online });
    racket.bench({
      state: phase, n: ti + 1, total: TESTS.length, rep: k + 1, reps: REPS,
      name: t ? t.name : '', say: t ? t.say : '', count: countLeft,
    });
    paint();
  }

  function paint() {
    const t = TESTS[ti];
    const running = phase !== 'idle' && phase !== 'finished';
    $('#test').classList.toggle('running', running);
    el.big.hidden = !running;
    if (running && t) {
      el.big.querySelector('.bt-step').textContent =
        `Movement ${ti + 1} of ${TESTS.length}  ·  repetition ${k + 1} of ${REPS}`;
      el.big.querySelector('.bt-name').textContent = t.name;
      el.big.querySelector('.bt-say').textContent = t.say;
    }
    el.count.hidden = phase !== 'counting';
    el.count.textContent = countLeft;
    const noPhone = !racket.online;
    /* Everything the player needs is here, in the court, at a size that reads
       from the middle of the room. Looking down at the phone mid-movement is
       the thing this is for avoiding, so the phone is a button and the court is
       the instrument panel. */
    const done = results.length;
    const total = TESTS.length * REPS;
    el.press.textContent =
      phase === 'counting'  ? 'Get into position'
    : phase === 'recording' ? 'Recording. Press the phone again when you have finished'
    : noPhone && running    ? 'Connect your phone on the Drill tab. Everything here is driven from it'
    : phase === 'armed'     ? (done
        ? `Saved ${done} of ${total}. Press your phone for repetition ${k + 1} of ${REPS}`
        : 'Press the button on your phone when you are ready')
    : phase === 'finished'  ? `All ${total} recorded`
    : '';

    // every take in the set, as a row of marks, so progress is never a mystery
    if (running || phase === 'finished') {
      let i = 0, cells = '';
      for (let m = 0; m < TESTS.length; m++) {
        for (let r = 0; r < REPS; r++, i++) {
          const state = results[i] ? 'done'
            : (m === ti && r === k && running) ? 'now' : 'todo';
          cells += `<i class="pg pg-${state}"></i>`;
        }
        if (m < TESTS.length - 1) cells += '<b class="pgsep"></b>';
      }
      el.prog.innerHTML = cells;
    } else el.prog.innerHTML = '';
    el.press.className = 'bt-press' + (phase === 'recording' ? ' rec' : '');
    el.now.querySelector('.k').textContent =
      phase === 'idle' ? 'Not running' : phase === 'finished' ? 'Finished'
      : `Movement ${ti + 1} of ${TESTS.length}`;
    el.name.textContent = t && phase !== 'idle' ? t.name : '—';
    el.say.textContent = t && phase !== 'idle' ? t.say : 'Open this tab with your phone connected.';
    for (const x of TESTS) $(`#tl-${x.id}`).className = '';
    if (t && phase !== 'idle' && phase !== 'finished') $(`#tl-${t.id}`).className = 'live';
    for (const r of results) $(`#tl-${r.id}`).className = r.why === 'done' ? 'done' : 'gaveup';
    el.start.disabled = false;
    el.start.textContent = running || phase === 'finished' ? 'Start the set again' : 'Begin';
    el.stop.disabled = !running;
    showPath();
  }

  /** The rings are a picture of the movement, not a gate. */
  function showPath() {
    const t = TESTS[ti];
    if (!t || phase === 'idle' || phase === 'finished') return sim.setCheckpoints([]);
    sim.setCheckpoints(t.points.map(p => ({ dir: p.dir, kind: t.track })));
    t.points.forEach((_, i) => sim.setCheckpointState(i, 'live'));
    el.dots.innerHTML = t.points.map(p => `<span class="dot">${p.label}</span>`).join('');
  }

  /* ---------- the run ---------- */
  function begin() {
    log.info('begin pressed on the court');
    results.length = 0;
    ti = 0; k = 0; phase = 'armed';
    el.done.hidden = true;
    sim.setView('mirror');
    goFullScreen();          // after the state change, never before
    announce();
    if (!raf) raf = requestAnimationFrame(tick);
    if (!racket.online)
      el.say.textContent = 'No phone is connected. Set it up on the Drill tab first; '
                         + 'the bench uses the same racket.';
  }

  function press() {               // the phone's button, whatever it means right now
    log.info('bench button', { phase });
    if (phase === 'armed') return countIn();
    if (phase === 'recording') return stopTake('done');
    if (phase === 'finished') return begin();
  }

  function countIn() {
    phase = 'counting';
    countLeft = COUNT_IN;
    announce();
    clearInterval(countTimer);
    countTimer = setInterval(() => {
      countLeft -= 1;
      if (countLeft > 0) return announce();
      clearInterval(countTimer);
      startTake();
    }, 1000);
  }

  function startTake() {
    log.info('recording started', { movement: TESTS[ti].id, rep: k + 1 });
    phase = 'recording';
    run = { samples: [], file: null, t0: performance.now() };
    racket.record(true, `${ti + 1} ${TESTS[ti].id} r${k + 1}`);
    announce();
  }

  function stopTake(why) {
    if (phase !== 'recording' || !run) { log.warn('stop ignored', { phase }); return; }
    log.info('recording stopped', { why, samples: run.samples.length });
    const t = TESTS[ti];
    const stats = summarise(run.samples, t.track);
    stats.movement = t.id; stats.repetition = k + 1; stats.completed = why === 'done';
    const label = `${ti + 1} ${t.id} r${k + 1}`;
    const line = oneLine(label, stats);
    results.push({ id: t.id, name: t.name, k, why, stats, line });
    racket.record(false);
    racket.report({ label, file: run.file, stats, line });
    run = null;
    renderResults();

    // next repetition, or next movement, or done
    if (k + 1 < REPS) { k += 1; }
    else if (ti + 1 < TESTS.length) { ti += 1; k = 0; }
    else { return finish(); }
    phase = 'armed';
    setTimeout(announce, GAP);
    announce();
  }

  function finish() {
    phase = 'finished';
    sim.setCheckpoints([]);
    el.done.hidden = false;
    el.done.innerHTML = 'Every movement recorded. The numbers are in the table above '
      + 'and saved to <code>recordings/</code>.';
    leaveFullScreen();
    announce();
  }

  function stop() {
    clearInterval(countTimer);
    if (phase === 'recording') racket.record(false);
    phase = 'idle'; run = null;
    sim.setCheckpoints([]);
    leaveFullScreen();
    announce();
  }

  /* Full screen is a nicety and must never be able to stop the bench starting.
   *
   * It did. `stage.requestFullscreen?.()` returns undefined where the method does
   * not exist, and calling .catch on undefined throws, so begin() died before it
   * had told the phone anything: the court looked inert and the phone stayed on
   * the drill page. Chromium has the method, which is why the checks never saw
   * it and a Safari on macOS 12 did. */
  const goFullScreen = () => {
    try {
      const stage = document.querySelector('.stage');
      const ask = stage.requestFullscreen || stage.webkitRequestFullscreen;
      if (!document.fullscreenElement && !document.webkitFullscreenElement && ask)
        Promise.resolve(ask.call(stage)).catch(() => {});
    } catch { /* the bench runs perfectly well in a window */ }
  };
  const leaveFullScreen = () => {
    try {
      const drop = document.exitFullscreen || document.webkitExitFullscreen;
      if ((document.fullscreenElement || document.webkitFullscreenElement) && drop)
        Promise.resolve(drop.call(document)).catch(() => {});
    } catch { /* nothing to undo */ }
  };

  function tick() {
    raf = requestAnimationFrame(tick);
    /* What the bench thinks is true, always on screen. Everything that has gone
       wrong here has been invisible: a phone on an old bundle, a court that threw
       before it told anyone, a tab that armed nothing. None of those can hide
       behind a blank panel now. */
    el.diag.innerHTML =
      `phase <b>${phase}</b> &nbsp; movement <b>${ti + 1}/${TESTS.length}</b> rep <b>${k + 1}</b><br>`
    + `relay <b>${racket.online ? 'frames arriving' : 'no frames'}</b> &nbsp; `
    + `phone build <b>${racket.appBuild || 'not reported'}</b><br>`
    + `takes saved <b>${results.length}</b>`;
    if (!racket.online) { el.live.textContent = 'phone offline'; return; }
    const st = racket.state;
    const shaft = [st.shaft.x, st.shaft.y, st.shaft.z];
    const face = [st.normal.x, st.normal.y, st.normal.z];
    el.live.textContent =
      `shaft ${shaft.map(v => v.toFixed(2)).join(', ')}   `
    + `face ${face.map(v => v.toFixed(2)).join(', ')}   ${st.w.toFixed(1)} rad/s`;
    // measurements no longer come from here; see sample() below
  }

  function renderResults() {
    const rows = results.map(r => {
      const s = r.stats, v = s.ok ? s.verdict[0] : { kind: 'nodata', say: s.reason };
      if (!s.ok) return `<tr><td>${r.name} <em>r${r.k + 1}</em></td><td colspan="5">${v.say}</td></tr>`;
      return `<tr class="v-${v.kind}">
        <td>${r.name} <em>r${r.k + 1}</em></td>
        <td>${s.hz} Hz</td>
        <td><strong>${s.ratio}</strong></td>
        <td>${s.swingShare === null ? '&mdash;' : (s.swingShare * 100).toFixed(0) + '%'}</td>
        <td>${s.returnedToStart}&deg;</td>
        <td>${v.say}</td></tr>`;
    }).join('');
    el.res.hidden = !rows;
    el.resBody.innerHTML = rows;
  }

  el.start.addEventListener('click', begin);
  el.stop.addEventListener('click', stop);

  /* A measurement per sensor frame, not per rendered frame.
   *
   * These were taken on the render loop, so every take inherited the frame rate
   * of a full-screen 3D scene: a real set recorded at 32 Hz when the phone was
   * sending 60. The measurement now rides the phone's own frames, so what is
   * recorded no longer depends on how hard the court happens to be working. */
  function sample(state) {
    if (phase !== 'recording' || !run) return;
    run.samples.push({
      t: performance.now(),
      shaft: [state.shaft.x, state.shaft.y, state.shaft.z],
      face: [state.normal.x, state.normal.y, state.normal.z],
      w: state.w, g: state.g ?? null,
    });
  }

  return {
    sample,
    get results() { return results; },
    /** The phone's button. */
    press,
    noteRecording(m) { if (run && m.on && m.file) run.file = m.file; },
    setActive(on) {
      log.info('tab', { open: on, phase });
      if (on) {
        if (!raf) raf = requestAnimationFrame(tick);
        // tell the phone the moment the tab opens, so it leaves the drill behind
        // without waiting for anything to be pressed on the laptop
        if (phase === 'idle') { phase = 'armed'; ti = 0; k = 0; results.length = 0;
                                el.done.hidden = true; sim.setView('mirror'); }
        announce();
      } else {
        cancelAnimationFrame(raf); raf = 0;
        if (phase !== 'idle' && phase !== 'finished') stop();
        racket.bench({ state: 'off' });
      }
    },
  };
}
