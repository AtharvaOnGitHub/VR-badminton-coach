// Play a recorded take back into the relay as if it were the phone.
//
//   node tools/replay-phone.mjs tools/fixtures/<take>.jsonl [speed]
//
// A take holds every frame the phone sent, so feeding it back drives the court
// through exactly the code a live phone drives. That makes a clean recording of a
// real arm into a reusable simulator: the bench, the gating, the frame maths and
// the statistics can all be exercised without anyone holding a phone.
//
// It is not a substitute for a real run. It replays one person's one performance,
// so it can show that something still works and cannot show that something new
// feels right.
import { readFileSync } from 'fs';
import { WebSocket } from 'ws';

const file = process.argv[2];
const speed = Number(process.argv[3]) || 1;
const loop = process.argv.includes('--loop');
if (!file) { console.log('usage: node tools/replay-phone.mjs <take.jsonl> [speed] [--loop]'); process.exit(1); }

const rows = readFileSync(file, 'utf8').trim().split('\n')
  .map(l => { try { return JSON.parse(l); } catch { return null; } })
  .filter(r => r && r.msg);
const frames = rows.filter(r => r.msg.type === 'frame' || r.msg.type === 'swing');
if (!frames.length) { console.log('no frames in that take'); process.exit(1); }

const seconds = (frames.at(-1).at - frames[0].at) / 1000;
console.log(`  ${file}\n  ${frames.length} frames over ${seconds.toFixed(1)}s`
          + (speed === 1 ? '' : ` at ${speed}x`));

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* Wait for the relay rather than dying on it.
 *
 * Started alongside the relay, this would sometimes reach the socket first and
 * exit, and then every take in the run came out empty while everything else
 * looked fine. A race that only shows up as missing data is worth the retry. */
async function connect(tries = 25) {
  for (let i = 0; i < tries; i++) {
    const sock = new WebSocket('ws://127.0.0.1:4179');
    const up = await new Promise(r => {
      sock.once('open', () => r(true));
      sock.once('error', () => r(false));
    });
    if (up) return sock;
    await sleep(200);
  }
  console.log('  the relay never came up on :4179');
  process.exit(1);
}
const ws = await connect();

await (async () => {
  ws.send(JSON.stringify({ hello: 'racket' }));
  // a take carries its own calibration; fall back to the nominal pose if not
  const cal = rows.find(r => r.msg.type === 'calibration')?.msg
           || { type: 'calibration', down: frames[0].msg.down || [1, 0, 0] };
  ws.send(JSON.stringify({ type: 'hand', hand: 'right' }));
  ws.send(JSON.stringify({ type: 'calibration', down: cal.down || [1, 0, 0] }));
  await sleep(250);

  do {
    let prev = frames[0].at;
    for (const f of frames) {
      const wait = Math.max(0, (f.at - prev) / speed);
      prev = f.at;
      if (wait > 0) await sleep(wait);
      if (ws.readyState !== 1) return;
      ws.send(JSON.stringify({ ...f.msg, t: Date.now() }));
    }
    if (loop) console.log('  looping');
  } while (loop && ws.readyState === 1);

  console.log('  done');
  ws.close();
})();

