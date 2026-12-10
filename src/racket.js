// The phone, as a racket.
//
// Connects to the relay and exposes the live racket state plus a swing event.
// What arrives is orientation and angular velocity. What does NOT arrive is
// position: integrating accelerometer drift makes a position estimate useless
// within about a second, so the racket's place in the world is derived from the
// player's court position, and only its ATTITUDE comes from the phone.
//
// HOW THE PHONE IS HELD
// Gripped like a racket handle, along its long edge, with the screen facing the
// player's leg. The top edge of the phone points in front of the player and the
// bottom edge points behind, so the top edge is the direction the racket's shaft
// and head extend in. That grip is what the rest-pose calibration records, and
// everything below is measured as a rotation away from it.

import * as THREE from '../vendor/three.module.js';
import { logger } from './log.js';

const log = logger('link');

const SWING_FULL = 16;     // rad/s treated as a full-power swing

const DEG = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ---------- orientation ----------
 *
 * DeviceMotion reports the phone's attitude the way the web does: alpha about the
 * vertical, then beta about the phone's own x, then gamma about its own y. In
 * three.js that is Euler order ZXY, and it gives the rotation that carries a
 * direction in the phone's frame to a direction in the world.
 *
 * The world it refers to is compass north and gravity, which the court knows
 * nothing about, so an absolute reading is useless here. What is useful is the
 * rotation AWAY FROM the player's own rest pose. Calibration stores the rest
 * attitude, and every frame after is the difference, which makes all of this
 * independent of which way the player happens to be facing in the room.          */
const quatFrom = (rot, out = new THREE.Quaternion()) =>
  out.setFromEuler(new THREE.Euler(rot.beta ?? 0, rot.gamma ?? 0, rot.alpha ?? 0, 'ZXY'));

export const restQuaternion = (ref) =>
  ref ? quatFrom({ alpha: ref.a, beta: ref.b, gamma: ref.g }) : null;

/* ---------- the player's own frame ----------
 *
 * ONE pose fixes it. The player holds the racket out in front, level, pointing at
 * the net, and holds still. That pose gives two independent directions in the
 * phone's own axes:
 *
 *   forward   the phone's top edge, because the racket extends from it. Known by
 *             definition of the grip, not measured.
 *   down      wherever the accelerometer says gravity is, measured.
 *
 * Two directions are a complete frame, so nothing else has to be assumed: not
 * which way the screen faces, not which hand, not which way the room points.
 *
 * Earlier versions worked the frame out from a written description of the grip and
 * got it wrong three times, because a description like "screen against your leg"
 * still leaves a half turn unaccounted for. A measurement does not.             */
const FWD_DEV = new THREE.Vector3(0, 1, 0);     // the phone's top edge: the shaft

function buildFrame(downArr) {
  // accG points along gravity, which was confirmed against a recorded rest take
  const down = (Array.isArray(downArr) && downArr.length === 3)
    ? new THREE.Vector3(...downArr).normalize()
    : new THREE.Vector3(1, 0, 0);               // the nominal grip, if never calibrated
  const fwd = FWD_DEV.clone().addScaledVector(down, -FWD_DEV.dot(down));
  if (fwd.lengthSq() < 0.04) fwd.set(0, 1, 0);  // the racket was not held level
  fwd.normalize();
  const up = down.clone().negate();
  const back = fwd.clone().negate();
  const right = new THREE.Vector3().crossVectors(up, back);
  return { right, up, back };
}

/** Rest-frame vector -> court axes. A left-hander is the mirror image in x. */
const makeToCourt = (frame) => (v, hand, out) => {
  const s = hand === 'left' ? -1 : 1;
  return out.set(s * v.dot(frame.right), v.dot(frame.up), v.dot(frame.back));
};

/**
 * Phone attitude -> a complete racket orientation in court axes.
 *
 * Returns the direction the shaft points and the direction the strings face. Those
 * two vectors are the whole racket, which is why the wrist now reaches the shot on
 * all three axes instead of the one that a single Euler angle gave.
 *
 * @param rot  this frame's {alpha,beta,gamma}, radians
 * @param refQ the rest pose quaternion from restQuaternion(), or null
 */
export function attitude(rot, refQ, hand = 'right',
                         shaft = new THREE.Vector3(), normal = new THREE.Vector3(),
                         down = null) {
  const q = quatFrom(rot);
  return fromRelative(refQ ? refQ.clone().invert().multiply(q) : q, hand, shaft, normal, down);
}

/**
 * The phone's own integrated rotation, as [w, x, y, z], already relative to the
 * player's rest pose.
 *
 * This is the path that is used when a phone is connected. The Euler path above is
 * kept for the keyboard fallback and for tests, but it cannot be trusted overhead:
 * the platform's ZXY order is degenerate when the middle angle reaches ninety
 * degrees, which for this grip is exactly the position an overhead shot is played
 * from. The phone therefore integrates its gyroscope from the rest pose and sends
 * the result, so nothing has to be reconstructed from angles at all.
 */
export function attitudeFromQuat(q, hand = 'right',
                                 shaft = new THREE.Vector3(), normal = new THREE.Vector3(),
                                 down = null) {
  const rel = new THREE.Quaternion(q[1], q[2], q[3], q[0]);   // three.js is xyzw
  return fromRelative(rel, hand, shaft, normal, down);
}

function fromRelative(rel, hand, shaft, normal, down = null) {
  const toCourt = makeToCourt(buildFrame(down));
  toCourt(new THREE.Vector3(0, 1, 0).applyQuaternion(rel), hand, shaft).normalize();
  toCourt(new THREE.Vector3(0, 0, 1).applyQuaternion(rel), hand, normal).normalize();

  // The face angles the shot model wants are just the direction the strings point.
  // Up and forward is a clear, flat is a drive, down and forward is a smash.
  // Deriving them from the face normal rather than from one Euler angle is what
  // makes all three axes of the wrist reach the shot.
  return {
    shaft, normal,
    pitchDeg: clamp(Math.asin(clamp(normal.y, -1, 1)) * DEG, -40, 55),
    yawDeg:   clamp(Math.atan2(normal.x, -normal.z) * DEG, -35, 35),
  };
}

export function createRacket({ onSwing, onStatus, onHand, onCalibrated,
                               onSession, onFeed, onRecording, onFrame,
                               onBenchGo } = {}) {
  let ws = null;
  let online = false;
  let refQ = null;                // the player's rest pose, as a quaternion
  let down = null;                // where gravity was at calibration, phone axes
  let appBuild = null;            // which build the phone reported
  let hand = 'right';
  const state = {
    pitchDeg: 0, yawDeg: 0, w: 0, g: null, lastFrame: 0,
    shaft:  new THREE.Vector3(0, 0, -1),    // at calibration it points at the net
    normal: new THREE.Vector3(1, 0, 0),     // the strings face out to the side
  };

  const readAttitude = (m) => {
    // Prefer the phone's own integrated rotation. Fall back to the Euler angles
    // only for an older phone build that does not send one.
    const a = Array.isArray(m.q) && m.q.length === 4
      ? attitudeFromQuat(m.q, hand, state.shaft, state.normal, down)
      : attitude(m.rot || {}, refQ, hand, state.shaft, state.normal, down);
    state.pitchDeg = a.pitchDeg;
    state.yawDeg = a.yawDeg;
  };

  const connect = (host = location.hostname, port = 4179) => {
    try { ws?.close(); } catch {}
    onStatus?.('connecting');
    ws = new WebSocket(`ws://${host}:${port}`);
    ws.onopen = () => { log.info('relay open', { host, port });
                        ws.send(JSON.stringify({ hello: 'court' })); onStatus?.('waiting'); };
    ws.onclose = () => { log.warn('relay closed'); online = false; onStatus?.('offline'); };
    ws.onerror = () => { log.error('relay error', { host, port }); online = false; onStatus?.('error'); };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'racket-online')  { online = true; appBuild = m.app || null;
                                         onStatus?.('racket connected', m.app || null); return; }
      if (m.type === 'hand')        { hand = m.hand === 'left' ? 'left' : 'right';
                                      onHand?.(hand); return; }
      if (m.type === 'calibration') { setRef(m.ref); down = m.down || null;
                                      onCalibrated?.(!!down); return; }
      if (m.type === 'racket-offline') { online = false; onStatus?.('waiting'); return; }
      // the player can start or stop the drill from the phone as well as from here
      if (m.type === 'session')     { onSession?.(!!m.on, 'phone'); return; }
      // a tap on the phone asks for the next shuttle
      if (m.type === 'feed')        { onFeed?.(); return; }
      // the relay answers a record request with the file it opened
      if (m.type === 'recording')   { onRecording?.(m); return; }
      // the player's thumb on the phone drives the test bench
      if (m.type === 'bench-go')    { onBenchGo?.(); return; }
      if (m.type === 'frame' || m.type === 'swing') {
        if (m.ref && !refQ) setRef(m.ref);       // phone re-sends its reference
        if (m.down && !down) down = m.down;
        readAttitude(m);
        state.w = m.w ?? 0;
        // magnitude of acceleration including gravity; near 9.81 means the phone is
        // being held rather than swung, which is what the filter needs to know
        state.g = m.accG ? Math.hypot(m.accG.x || 0, m.accG.y || 0, m.accG.z || 0) : null;
        state.lastFrame = performance.now();
        online = true;
        onFrame?.(m, state);
      }
      if (m.type === 'swing') {
        onSwing?.({
          pitchDeg: state.pitchDeg, yawDeg: state.yawDeg,
          power: Math.max(0.15, Math.min(1, (m.w ?? 0) / SWING_FULL)),
          w: m.w ?? 0, source: 'phone',
          // how long ago the peak of the stroke was, measured on the phone so no
          // clock has to agree with any other clock
          ageMs: m.ageMs ?? 0,
        });
      }
    };
  };

  const setRef = (ref) => { refQ = restQuaternion(ref); };

  const tell = (msg) => {
    if (ws?.readyState === 1) { ws.send(JSON.stringify(msg)); log.trace('sent', msg); }
    else log.warn('dropped, no relay', { type: msg.type });
  };

  /* ---- what the court sends back to the phone ----
   *
   * Each of these is a different haptic on the phone, and each one has exactly one
   * meaning. `contact` is the only routine one: the shuttle met the strings, and the
   * strength of the tap is the power of the shot. A whiff sends nothing, because a
   * buzz on every miss is noise and the court already shows the miss. `alert` is the
   * harsh one, reserved for the drill stopping, and it never travels alone: the court
   * shows the same words at the same moment. */
  const contact = (power = 0.6, kind = '') => tell({ type: 'contact', power, kind });
  const alertPhone = (title, detail) => tell({ type: 'alert', title, detail });
  const setSession = (on) => tell({ type: 'session', on });
  const record = (on, label) => tell({ type: 'record', on, label });
  /** Tell the phone what the bench is doing, so it can show it. */
  const bench = (payload) => tell({ type: 'bench', ...payload });
  /** Which build the court is, so the phone can show a mismatch rather than hide it. */
  const hello = (build) => tell({ type: 'court-build', build });
  /** Court log lines, sent to the relay so they land in the session file. */
  const sendLog = (line) => { if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'log', ...line })); };
  const report = (payload) => tell({ type: 'report', ...payload });

  return {
    connect, contact, alertPhone, setSession, record, report, bench, hello,
    log: sendLog,
    get connected() { return ws?.readyState === 1; },
    get online() { return online && performance.now() - state.lastFrame < 2000; },
    get state() { return state; },
    get hand() { return hand; },
    get calibrated() { return !!down; },
    get appBuild() { return appBuild; },
    setHand(h) { hand = h === 'left' ? 'left' : 'right'; },
    /** Used when no phone is connected, so the court is still playable. */
    fallbackSwing: () => ({ pitchDeg: -12, yawDeg: 0, power: 0.75, w: 0, source: 'keyboard' }),
  };
}
