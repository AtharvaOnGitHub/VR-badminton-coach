// Shadow Racket — turns a phone into the racket.
//
// What the phone can actually sense, and what it cannot:
//   orientation      reliable (DeviceMotion.rotation)   -> racket face angle
//   rotation rate    reliable (gyroscope)               -> swing speed, swing plane
//   acceleration     reliable                           -> impact confirmation
//   POSITION         NOT USABLE. Double-integrating accelerometer drift makes a
//                    position estimate worthless in under a second, so the court
//                    position comes from the player's feet, not from this device.
//
// Nothing is counted until the player has armed the session. Four things have to be
// true first: a hand is chosen, the rest pose is set, the court has confirmed it can
// see the racket move, and the player has pressed Start. Before that the sensor still
// streams, so the court can show the player themselves, but no swing is recorded.
//
// Haptics carry exactly one meaning each:
//   impact        the shuttle met the strings. Strength is the shot's power
//   success tick  the rest pose was captured, which happens with the phone out of sight
//   error buzz    something is wrong and the drill has stopped. The court says what
// A whiff is silent. The court shows it, and a buzz for every miss would be noise.

import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, Pressable, StyleSheet, StatusBar, ScrollView } from 'react-native';
import { DeviceMotion } from 'expo-sensors';
import { useKeepAwake } from 'expo-keep-awake';
import * as Haptics from 'expo-haptics';
import * as Q from './quat.mjs';
import Constants from 'expo-constants';

/* The laptop's address, without anyone typing it.
 *
 * Expo Go is already talking to the development server on that machine, so the
 * address is sitting in the app's own config. Asking the player to read it off a
 * screen and retype it was the largest single cause of a failed connection, and it
 * is information the phone already had. */
const laptopAddress = () => {
  const uri = Constants.expoConfig?.hostUri
           || Constants.expoGoConfig?.debuggerHost
           || '';
  const host = String(uri).split(':')[0];
  return /^[0-9a-zA-Z.\-]+$/.test(host) && host ? host : '';
};

const CONNECT_TIMEOUT = 6000;   // ms before a silent connection is called failed

/* What this bundle is.
 *
 * Expo Go keeps the bundle it downloaded, so a phone can sit on old code while
 * the laptop runs new code, and every symptom then looks like a bug that was
 * already fixed. The court sends its own build when they connect and the phone
 * shows both, so a mismatch is something you can see rather than something you
 * have to suspect. Bump this whenever the app changes. */
const APP_BUILD = 'bench-2';

/* The phone logs to the console and to the relay, so everything the system did
   ends up in one place rather than on a device nobody can read. */
const wire = { send: null };
let logSeq = 0;
function plog(level, msg, data) {
  const line = `${String(++logSeq).padStart(4, '0')} ${level.padEnd(5)} phone   ${msg}`
             + (data === undefined ? '' : '  ' + JSON.stringify(data));
  (level === 'error' ? console.error : console.log)(line);
  try { wire.send?.({ type: 'log', level, source: 'phone', msg, data }); } catch {}
}
const plogI = (m, d) => plog('info', m, d);
const plogW = (m, d) => plog('warn', m, d);

/* Which page to open on. Always the first one on a phone; the web build reads it
 * from the query string so the checks can walk every page. Three of the four need
 * a sensor to reach by hand, and a page nothing ever renders is a page where a
 * stale identifier survives until someone's phone throws on it. */
const startPage = () => {
  try {
    const p = Number(new URLSearchParams(location.search).get('page'));
    return Number.isFinite(p) ? Math.max(0, Math.min(3, p)) : 0;
  } catch { return 0; }
};
const PROBE_TIMEOUT = 3500;

/* Which of the two things went wrong.
 *
 * The court page is served over HTTP on 4178 and the racket link is a socket on
 * 4179. Asking for the page first separates "this phone cannot reach that laptop
 * at all", which is a network between them, from "it can reach it but the relay
 * is not answering", which is something on the laptop. Without that, every
 * failure looks the same and the player has nothing to act on. */
async function probeCourt(host) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT);
  try {
    const r = await fetch(`http://${host}:4178/lan.json?t=${Date.now()}`, { signal: ctl.signal });
    return r.ok ? 'court-reachable' : 'court-odd';
  } catch { return 'unreachable'; }
  finally { clearTimeout(timer); }
}

const HZ = 60;
const MIN_GAP_MS = 350;     // refractory period between swings
const MIN_HOLD_MS = 55;     // a real swing sustains its speed; a flick does not
const CAL_MS = 900;         // how long we average the rest pose over
const AIM_FLAT = 0.55;      // how far from hanging the racket has to be to read a direction
const AIM_STILL = 0.7;      // rad/s below which the racket counts as held
const AIM_HOLD = 800;       // ms it has to stay out and still before the aim is taken
const CAL_GIVEUP = 9000;    // ms of watching with nothing usable before saying so

// A badminton swing is far faster than anything the hand does while holding a phone,
// so the threshold can sit high. These are deliberately adjustable: the right number
// depends on grip and on how hard the player actually swings indoors.
const SENS = {
  light:  { enter: 11, leave: 5, label: 'Light',  hint: 'gentle shadow swings' },
  normal: { enter: 15, leave: 6, label: 'Normal', hint: 'a committed stroke' },
  firm:   { enter: 20, leave: 8, label: 'Firm',   hint: 'full-power only' },
};

const tick  = () => Haptics.selectionAsync().catch(() => {});
const good  = () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
const wrong = () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
const hit = (power = 0.6) => {
  const style = power < 0.4 ? Haptics.ImpactFeedbackStyle.Light
              : power < 0.72 ? Haptics.ImpactFeedbackStyle.Medium
              : Haptics.ImpactFeedbackStyle.Heavy;
  Haptics.impactAsync(style).catch(() => {});
};

const STEPS = ['Connect', 'Hand', 'Grip', 'Start'];

/** The frame every setup page sits in.
 *
 *  Defined here and NOT inside App. A component declared inside another is a new
 *  function on every render, so React treats it as a different type and throws the
 *  whole subtree away each time. With the sensor re-rendering at 60 Hz that meant
 *  buttons were destroyed between finger-down and finger-up, and the address field
 *  could not hold focus. Nothing in the setup pages was pressable. */
function Chrome({ page, alert, onBack, children }) {
  return (
    <View style={s.page}>
      <StatusBar barStyle="light-content" />
      <View style={s.crumbs}>
        {STEPS.map((label, i) => (
          <View key={label} style={[s.crumb, i === page && s.crumbOn, i < page && s.crumbDone]}>
            <Text style={[s.crumbTxt, i === page && s.crumbTxtOn]}>{label}</Text>
          </View>
        ))}
      </View>
      {alert &&
        <View style={s.alertCard}>
          <Text style={s.alertTitle}>{alert.title}</Text>
          <Text style={s.alertBody}>{alert.detail}</Text>
        </View>}
      <ScrollView contentContainerStyle={s.pageBody} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
      {onBack &&
        <Pressable style={s.backBtn} onPress={onBack}>
          <Text style={s.backTxt}>Back</Text>
        </Pressable>}
    </View>
  );
}

export default function App() {
  try { useKeepAwake(); } catch {}   // a nicety, and not worth a blank screen
  const [host, setHost] = useState(laptopAddress());
  const [status, setStatus] = useState('idle');
  const [peak, setPeak] = useState(0);
  const [swings, setSwings] = useState(0);
  const [live, setLive] = useState({ a: 0, b: 0, g: 0, w: 0 });
  const [hand, setHand] = useState(null);          // 'right' | 'left'
  const [cal, setCal] = useState(null);            // rest pose, averaged
  const [calibrating, setCalibrating] = useState(false);
  const [hint, setHint] = useState('');
  const [failure, setFailure] = useState(null);
  const [bench, setBench] = useState(null);   // what the test bench is doing, or null
  const [courtBuild, setCourtBuild] = useState('');
  const [sens, setSens] = useState('normal');
  const [armed, setArmed] = useState(false);       // the drill is running
  const [alert, setAlert] = useState(null);        // { title, detail }
  const [page, setPage] = useState(startPage());   // 0 connect, 1 hand, 2 grip, 3 ready
  const [sensorOk, setSensorOk] = useState(true);  // false where there is no motion sensor

  const ws = useRef(null);
  const inSwing = useRef(false);
  const best = useRef(null);
  const swingStart = useRef(0);
  const lastSwing = useRef(0);
  const sub = useRef(null);
  const calBuf = useRef(null);
  const armedRef = useRef(false);
  const sensRef = useRef(SENS.normal);
  const lastUi = useRef(0);
  // orientation, integrated from the gyroscope since calibration. See quat.mjs for
  // why this does not go through the platform's Euler angles.
  const qRef2 = useRef([1, 0, 0, 0]);
  const gRest = useRef(null);
  const lastT = useRef(0);
  const calSince = useRef(0);
  const calGiveUp = useRef(null);
  const statusRef = useRef('idle');
  const calibratingRef = useRef(false);
  const downRef = useRef(null);

  const send = (msg) => {
    const sock = ws.current;
    if (sock && sock.readyState === 1) sock.send(JSON.stringify(msg));
    else plogW('dropped, no link', { type: msg.type });
  };
  wire.send = (msg) => {
    const sock = ws.current;
    if (sock && sock.readyState === 1) sock.send(JSON.stringify(msg));
  };

  /* Connecting, with the state always visible.
   *
   * Three faults were in here. There was no timeout, so a connection that simply
   * hung left the player watching the word "connecting" for over a minute with
   * nothing to act on. The button stayed live, so tapping again opened a second
   * socket while the first was still dying, and the two raced to set the status.
   * And a socket closing was treated as a drill dropping out even when it had
   * never opened.
   *
   * The pattern is the one Lecture 20 gives for tracking loss: signal the degraded
   * state for as long as it is degraded, and say what the player can do about it.
   */
  const connect = () => {
    if (status === 'connecting') return;
    tick();
    try { ws.current?.close(); } catch {}
    setStatus('connecting');
    setFailure(null);
    plogI('connecting', { host, app: APP_BUILD });

    const sock = new WebSocket(`ws://${host}:4179`);
    ws.current = sock;
    const mine = () => ws.current === sock;      // a superseded socket says nothing

    const timer = setTimeout(() => {
      if (!mine() || sock.readyState === 1) return;
      try { sock.close(); } catch {}
      setStatus('failed');
      wrong();
      if (!host) {
        setFailure('No address yet. Open the court page on the laptop and type the '
                 + 'address it shows next to the QR code.');
        return;
      }
      setFailure(`No answer from ${host}. Checking why\u2026`);
      probeCourt(host).then((r) => {
        setFailure(r === 'unreachable'
          ? `This phone cannot reach ${host} at all. You are either on a different `
            + `network, or this one keeps devices apart, which university and `
            + `shared Wi-Fi usually does. Turn on your phone's hotspot, join the `
            + `laptop to it, and use the address the court then shows.`
          : `${host} is there, but nothing is answering on the racket port. Check `
            + `the court is running: it starts the relay alongside itself.`);
      });
    }, CONNECT_TIMEOUT);

    sock.onopen = () => {
      if (!mine()) { try { sock.close(); } catch {} return; }
      clearTimeout(timer);
      // the build travels with the greeting, so the court can say when the
      // phone is running an older bundle than the laptop is serving
      sock.send(JSON.stringify({ hello: 'racket', app: APP_BUILD }));
      if (hand) sock.send(JSON.stringify({ type: 'hand', hand }));
      if (downRef.current) sock.send(JSON.stringify(
        { type: 'calibration', down: downRef.current }));
      setStatus('connected');
      plogI('connected', { host, app: APP_BUILD });
      good();
      setPage((p) => (p === 0 ? 1 : p));
    };
    sock.onclose = () => {
      if (!mine()) return;
      clearTimeout(timer);
      // only a connection that was up can be said to have dropped
      if (statusRef.current === 'connected') {
        setStatus('dropped');
        setFailure('The court stopped answering. Check it is still open on the laptop.');
        stopSession('The link to the court dropped.');
      }
    };
    sock.onerror = () => {
      if (!mine()) return;
      clearTimeout(timer);
      setStatus('failed');
      setFailure(`Could not reach ${host || 'the laptop'} on this network.`);
    };
    sock.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }


      // a shuttle met the strings. This is the only routine haptic
      if (m.type === 'contact') { hit(m.power ?? 0.6); return; }

      // something is wrong and the drill has stopped. The court shows the reason too
      if (m.type === 'alert') {
        setAlert({ title: m.title || 'Stopped', detail: m.detail || '' });
        setArmed(false); armedRef.current = false;
        wrong();
        return;
      }

      /* The bench. The court says where it is and the phone shows it, because
         the player is standing in the middle of the room and the phone is the
         only thing within reach. One button, whose meaning is whatever the
         current step needs it to be. */
      if (m.type === 'court-build') { plogI('court build', { build: m.build });
                                      setCourtBuild(m.build || ''); return; }

      if (m.type === 'bench') {
        plogI('bench', { state: m.state, movement: m.name, rep: m.rep });
        const off = m.state === 'off' || !m.state;
        setBench(off ? null : m);
        if (m.state === 'recording') hit(0.5);
        if (m.state === 'finished') good();
        return;
      }

      if (m.type === 'session') {
        setArmed(!!m.on); armedRef.current = !!m.on;
        if (m.on) { setSwings(0); setAlert(null); tick(); }
        return;
      }
    };
  };

  useEffect(() => { sensRef.current = SENS[sens]; }, [sens]);
  useEffect(() => { statusRef.current = status; }, [status]);

  const onFrame = (d) => {
      const r = d.rotation || { alpha: 0, beta: 0, gamma: 0 };
      const rr = d.rotationRate || { alpha: 0, beta: 0, gamma: 0 };
      /* expo-sensors documents rotationRate in DEGREES per second, and maps the
         device axes as alpha = z, beta = y, gamma = x. Both of those were wrong
         here before: the conversion was applied only when a value happened to
         exceed 50, so slow movement was fed to the integrator as radians when it
         was degrees, 57 times too fast; and x and y were swapped. Neither showed
         while the rates were used only for a swing-speed magnitude. */
      const D2R = Math.PI / 180;
      const wx = (rr.gamma || 0) * D2R;
      const wy = (rr.beta  || 0) * D2R;
      const wz = (rr.alpha || 0) * D2R;
      const w = Math.hypot(wx, wy, wz);
      // The readout is for a human to glance at, so it is redrawn about eight times
      // a second. Re-rendering on all sixty sensor frames costs the whole tree and
      // buys nothing the eye can use. Swing detection below still sees every frame.
      const nowMs = Date.now();
      if (nowMs - lastUi.current > 120) {
        lastUi.current = nowMs;
        setLive({ a: r.alpha, b: r.beta, g: r.gamma, w });
      }

      const acc = d.accelerationIncludingGravity || null;
      const accV = acc ? [acc.x || 0, acc.y || 0, acc.z || 0] : null;

      // integrate the gyroscope, corrected towards gravity
      const tSec = d.rotationRate?.timestamp ?? (Date.now() / 1000);
      const dt = lastT.current ? Math.min(0.1, Math.max(0.002, tSec - lastT.current)) : 1 / HZ;
      lastT.current = tSec;
      qRef2.current = Q.step(qRef2.current, [wx, wy, wz], dt, accV, gRest.current);

      /* Watching for the calibration pose. Three conditions: the phone is not
         being accelerated beyond gravity, it is not turning, and it is held level
         rather than hanging. Level is the test that matters, because a hanging
         racket points along gravity and then there is no forward to read. */
      if (calibratingRef.current && accV) {
        const mag = Math.hypot(accV[0], accV[1], accV[2]);
        const level = Math.abs(Q.unit(accV)[1]) < 0.4;      // top edge square to gravity
        const calm = Math.abs(mag - 9.81) < 1.5 && w < 0.7;
        setHint(!level ? 'raise it out in front, level with your shoulder'
                : !calm ? 'hold it steady'
                : 'holding\u2026');
        if (level && calm) {
          calBuf.current.push(accV);
          if (!calSince.current) calSince.current = nowMs;
          if (nowMs - calSince.current >= CAL_MS) {
            const buf = calBuf.current;
            calibratingRef.current = false; calBuf.current = []; calSince.current = 0;
            clearTimeout(calGiveUp.current);
            setCalibrating(false); setHint('');
            finishCalibration(buf);
          }
        } else { calBuf.current = []; calSince.current = 0; }
      }

      const frame = {
        t: Date.now(),
        down: downRef.current,
        rot: { alpha: r.alpha, beta: r.beta, gamma: r.gamma },
        q: qRef2.current,
        rate: { x: wx, y: wy, z: wz }, w,
        acc: d.acceleration || { x: 0, y: 0, z: 0 },
        // gravity included, because this is what the filter corrects against and a
        // recorded take has to be replayable through the same filter
        accG: acc ? { x: acc.x, y: acc.y, z: acc.z } : null,
      };

      // Frames always stream, armed or not, because that is how the player sees
      // themselves on the court before they start.
      const sock = ws.current;
      if (sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'frame', ...frame }));

      // --- swing detection: a sustained peak in angular speed, with hysteresis ---
      if (!armedRef.current) { inSwing.current = false; return; }
      const { enter, leave } = sensRef.current;
      const now = Date.now();
      if (!inSwing.current && w > enter && now - lastSwing.current > MIN_GAP_MS) {
        inSwing.current = true; best.current = frame; swingStart.current = now;
      } else if (inSwing.current) {
        if (w > (best.current?.w ?? 0)) best.current = frame;
        if (w < leave) {
          const held = now - swingStart.current;
          inSwing.current = false;
          lastSwing.current = now;
          if (held < MIN_HOLD_MS) return;      // a flick of the wrist, not a stroke
          const b = best.current;
          setPeak(Math.round(b.w * 10) / 10);
          setSwings((n) => n + 1);
          if (sock && sock.readyState === 1)
            // the peak of the stroke happened before the arm slowed down; the
            // court needs to know how long before, or it reads the shuttle late
            sock.send(JSON.stringify({ type: 'swing', ...b, ageMs: now - b.t }));
        }
      }
  };

  /* The sensor, guarded.
   *
   * Subscribing can throw where there is no motion sensor at all, and an
   * exception here takes the whole screen down with it: that is how a working
   * Connect button turns into a blank page. If there is no sensor the app still
   * runs, says so, and the court can be driven from the keyboard instead. */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let available = true;
      try { available = await DeviceMotion.isAvailableAsync(); } catch { available = false; }
      if (cancelled) return;
      if (!available) { setSensorOk(false); return; }
      try {
        DeviceMotion.setUpdateInterval(1000 / HZ);
        sub.current = DeviceMotion.addListener(onFrame);
      } catch { setSensorOk(false); }
    })();
    return () => { cancelled = true; sub.current?.remove(); };
  }, []);

  /* Two poses. The first fixes which way is down, the second which way the player
     is facing. Nothing the phone can sense tells it the second, so it is shown
     once rather than assumed, which is what two earlier guesses got wrong. */
  /* Calibration: one pose, taken automatically.
   *
   * The player holds the racket out in front, level, pointing at the net, and
   * holds still. That single pose carries everything: the phone's top edge is the
   * racket, so it is forward by definition, and the accelerometer says where down
   * is. Two directions are a whole frame.
   *
   * It is taken rather than tapped because at arm's length the screen faces away,
   * so any button means pressing it before the arm is out. The first version did
   * exactly that and recorded the pose with the racket still hanging. */
  const beginCalibration = () => {
    tick();
    calBuf.current = []; calSince.current = 0;
    calibratingRef.current = true;
    setCalibrating(true);
    setCal(null);
    setHint('hold it out in front, level, pointing at the net');
    clearTimeout(calGiveUp.current);
    // Watching forever is its own failure. If the pose never arrives, say why
    // rather than leaving the word "watching" on screen.
    calGiveUp.current = setTimeout(() => {
      if (!calibratingRef.current) return;
      calibratingRef.current = false;
      setCalibrating(false); setHint('');
      wrong();
      setAlert({ title: 'Could not read the pose',
                 detail: sensorOk
                   ? 'Hold the racket out in front, level with your shoulder, and keep '
                     + 'it still for a moment. It is taken automatically.'
                   : 'This device reports no motion sensor, so there is nothing to read.' });
    }, CAL_GIVEUP);
  };

  const finishCalibration = (buf) => {
    const n = buf.length;
    const mean = buf.reduce((s, v) => [s[0]+v[0]/n, s[1]+v[1]/n, s[2]+v[2]/n], [0, 0, 0]);
    const down = Q.unit(mean);
    downRef.current = down;
    qRef2.current = [1, 0, 0, 0];
    gRest.current = down;
    lastT.current = 0;
    setCal(down);
    good();
    plogI('calibrated', { down: down.map(v => +v.toFixed(2)) });
    send({ type: 'calibration', down });
    setPage(3);
  };

  const chooseHand = (h) => { tick(); plogI('hand', { hand: h }); setHand(h);
                              send({ type: 'hand', hand: h }); setPage(2); };

  const ready = !!hand && !!cal && status === 'connected';

  const startSession = () => {
    if (!ready) return;
    tick();
    setSwings(0); setAlert(null);
    setArmed(true); armedRef.current = true;
    send({ type: 'session', on: true });
  };

  const stopSession = (why) => {
    if (!armedRef.current) return;
    setArmed(false); armedRef.current = false;
    send({ type: 'session', on: false });
    if (why) { setAlert({ title: 'Drill stopped', detail: why }); wrong(); }
  };

  const dot = { idle: '#888', connecting: '#e0a040', connected: '#3fd08a' }[status] || '#ff6b6b';
  const S = SENS[sens];

  /* ---------------- the test bench ----------------
   *
   * One screen, one button. What the button does depends on the step, and the
   * step is shown above it, so there is never a question of what pressing it
   * will do. Everything is sized to be read and hit without looking carefully:
   * the player is holding this at their side in the middle of a room. */
  if (bench) {
    const st = bench.state;
    const label = st === 'armed' ? 'Start' : st === 'counting' ? String(bench.count)
                : st === 'recording' ? 'Stop' : st === 'finished' ? 'Again' : '';
    const tint = st === 'recording' ? '#8f2f2f' : st === 'counting' ? '#8a6a20'
               : st === 'finished' ? '#2f5f8f' : '#2f8f5f';
    const sub = st === 'armed' ? 'Press when you are in position'
              : st === 'counting' ? 'Get ready'
              : st === 'recording' ? 'Recording. Press to finish'
              : st === 'finished' ? 'All movements recorded' : '';
    return (
      <View style={s.page}>
        <StatusBar barStyle="light-content" />
        <View style={s.benchTop}>
          <Text style={s.benchStep}>
            {st === 'finished' ? 'Done'
              : `Movement ${bench.n} of ${bench.total}  \u00b7  rep ${bench.rep} of ${bench.reps}`}
          </Text>
          <Text style={s.benchName}>{st === 'finished' ? 'Finished' : bench.name}</Text>
          <Text style={s.benchSay}>{st === 'finished' ? '' : bench.say}</Text>
        </View>
        <Pressable style={[s.benchBtn, { backgroundColor: tint }]}
          onPress={() => { tick(); plogI('bench button pressed', { state: st });
                           send({ type: 'bench-go' }); }}
          disabled={st === 'counting'}>
          <Text style={s.benchBtnTxt}>{label}</Text>
        </Pressable>
        <Text style={s.benchSub}>{sub}</Text>
      </View>
    );
  }

  /* ---------------- playing ---------------- */
  if (armed) {
    return (
      <View style={s.wrap}>
        <StatusBar barStyle="light-content" />
        <View style={s.liveTop}>
          <View style={[s.dot, { backgroundColor: '#3fd08a' }]} />
          <Text style={s.status}>drill running · {hand} handed · {S.label.toLowerCase()}</Text>
        </View>

        {/* The whole screen feeds the next shuttle. The phone is in the player's
            hand at hip height and they are watching the court, so the target has
            to be the size of the phone rather than the size of a button. */}
        <Pressable style={s.liveBody} onPress={() => { tick(); send({ type: 'feed' }); }}>
          <Text style={s.big}>{swings}</Text>
          <Text style={s.cap}>swings this session</Text>
          <Text style={s.metric}>peak {peak} rad/s · counts above {S.enter}</Text>
          <View style={s.barTrack}>
            <View style={[s.barFill,
              { width: `${Math.min(100, (live.w / (S.enter * 1.6)) * 100)}%`,
                backgroundColor: live.w > S.enter ? '#7ff0b4' : '#3fd08a' }]} />
          </View>
          <Text style={s.liveNote}>
            Tap anywhere to feed the next shuttle.
          </Text>
          <Text style={s.liveNote}>
            Watch the court, not the phone. You will feel the strings when the shuttle
            is met. A miss is silent, and the court will tell you why.
          </Text>
        </Pressable>

        <Pressable style={s.stopBtn} onPress={() => { tick(); stopSession(); }}>
          <Text style={s.btnText}>Stop the drill</Text>
        </Pressable>
      </View>
    );
  }

  /* ---------------- setting up ----------------
   *
   * One thing per page, in the order the player has to do them: attach the phone,
   * say which hand, set the grip, then start. The last page is deliberately almost
   * empty, because by then the player is standing up with the phone in their hand
   * and should be looking at the court rather than reading. */
  /* ---- 1. connect ----
   *
   * One job on this page, stated once, at a size that can be read at arm's length.
   * The state of the connection is the largest thing on it, because while it is
   * the only thing happening it is the only thing worth showing. Nothing here
   * talks about anything other than connecting.
   */
  const CONN = {
    idle:       { tone: '#8b96a2', head: 'Not connected',  say: 'Tap connect when the court is open on your laptop.' },
    connecting: { tone: '#e0a040', head: 'Connecting\u2026', say: 'Looking for the court.' },
    connected:  { tone: '#3fd08a', head: 'Connected',      say: 'The court has your racket.' },
    failed:     { tone: '#ff6b6b', head: 'No answer',      say: '' },
    dropped:    { tone: '#ff6b6b', head: 'Lost the court', say: '' },
  };

  if (page === 0) {
    const c = CONN[status] || CONN.failed;
    const busy = status === 'connecting';
    return (
      <Chrome page={page} alert={alert}>
        <Text style={s.title}>Connect to the court</Text>

        <View style={[s.state, { borderColor: c.tone }]}>
          <View style={s.stateRow}>
            <View style={[s.bigDot, { backgroundColor: c.tone }]} />
            <Text style={[s.stateHead, { color: c.tone }]}>{c.head}</Text>
          </View>
          <Text style={s.stateSay}>{failure || c.say}</Text>
        </View>

        <Text style={s.fieldLabel}>Laptop address</Text>
        <TextInput style={[s.input, busy && s.inputOff]} value={host} onChangeText={setHost}
          editable={!busy}
          autoCapitalize="none" autoCorrect={false} keyboardType="numbers-and-punctuation"
          placeholder="192.168.0.10" placeholderTextColor="#4a545e" />

        <Pressable style={[s.bigBtn, busy && s.bigBtnBusy,
                           status === 'connected' && s.bigBtnDone]}
          onPress={connect} disabled={busy}>
          <Text style={[s.bigBtnTxt, busy && s.bigBtnTxtBusy]}>
            {busy ? 'Connecting\u2026' : status === 'connected' ? 'Connected' : 'Connect'}
          </Text>
        </Pressable>

        {!sensorOk &&
          <Text style={s.warnNote}>
            This device reports no motion sensor, so it cannot act as a racket.
          </Text>}
        <Text style={s.build}>
          app {APP_BUILD}{courtBuild ? `  ·  court ${courtBuild}` : ''}
        </Text>
      </Chrome>
    );
  }

  /* ---- 2. hand ---- */
  if (page === 1) return (
    <Chrome page={page} alert={alert} onBack={() => { tick(); setPage(page - 1); }}>
      <Text style={s.h1}>Which hand?</Text>
      <Text style={s.sub}>This mirrors your hitting shoulder, the racket you see on
        court, and what it costs you to reach across your body.</Text>
      <View style={s.handRow}>
        {['left', 'right'].map((h) => (
          <Pressable key={h} onPress={() => chooseHand(h)}
            style={[s.handBig, hand === h && s.handBtnOn]}>
            <Text style={[s.handTxt, hand === h && s.handTxtOn]}>
              {h === 'left' ? 'Left' : 'Right'}
            </Text>
          </Pressable>
        ))}
      </View>
    </Chrome>
  );

  /* ---- 3. grip and rest pose ---- */
  if (page === 2) return (
    <Chrome page={page} alert={alert} onBack={() => { tick(); setPage(page - 1); }}>
      <Text style={s.h1}>Your grip</Text>
      <Text style={s.sub}>Hold the phone the way the picture shows. Everything the
        court reads is measured from one pose, and it is taken for you.</Text>

      <View style={s.calCard}>
        <PoseFigure hand={hand ?? 'right'} />
        <View style={s.calRight}>
          <Text style={s.calHead}>Hold it like a handle</Text>
          <Text style={s.calBody}>
            In your {hand === 'left' ? 'left' : 'right'} hand, gripped along its long
            edge. The racket grows out of the <Text style={s.em}>top edge</Text>, so
            that edge is the racket head.
          </Text>
          <Text style={s.calBody}>
            Then hold it <Text style={s.em}>out in front of you, level, pointing at
            the net</Text>, and keep still. That one pose tells the court which way
            is down and which way you are facing. Nothing to press.          </Text>
        </View>
      </View>

      {calibrating
        ? <View style={s.aimBox}>
            <Text style={s.aimTxt}>{hint}</Text>
            <View style={s.barTrack}>
              <View style={[s.barFill, { width: hint === 'holding\u2026' ? '100%'
                                                : hint === 'hold it steady' ? '60%' : '20%' }]} />
            </View>
          </View>
        : cal
          ? <Text style={s.calOk}>Calibrated. The court has your grip and your direction.</Text>
          : null}

      <Pressable style={[s.calBtn, calibrating && s.calBtnBusy]}
        onPress={beginCalibration} disabled={calibrating}>
        <Text style={s.btnText}>
          {calibrating ? 'Watching\u2026' : cal ? 'Calibrate again' : 'Calibrate'}
        </Text>
      </Pressable>
    </Chrome>
  );

  /* ---- 4. ready ---- */
  return (
    <View style={s.page}>
      <StatusBar barStyle="light-content" />
      <View style={s.readyBody}>
        <Pressable style={[s.goBtn, !ready && s.goBtnOff]}
          onPress={startSession} disabled={!ready}>
          <Text style={[s.goTxt, !ready && s.goTxtOff]}>Start</Text>
        </Pressable>
        <Text style={s.readyNote}>
          {ready
            ? `${hand === 'left' ? 'Left' : 'Right'} handed, rest position set. Watch the court.`
            : !cal ? 'Calibrate first, on the Grip page.'
            : 'Reconnect the phone to start.'}
        </Text>
      </View>
      <View style={s.readyActs}>
        <Pressable style={s.backBtnWide} onPress={() => { tick(); setPage(0); }}>
          <Text style={s.backTxt}>Back</Text>
        </Pressable>
        {/* Recalibrating happens here, standing where the player is. Sending them
            back a page to do it means walking to the phone and back, and the pose
            is the one thing that must not be disturbed on the way. */}
        <Pressable style={[s.backBtnWide, calibrating && s.calBtnBusy]}
          onPress={beginCalibration} disabled={calibrating}>
          <Text style={s.backTxt}>{calibrating ? (hint || 'Hold it there\u2026') : 'Recalibrate'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Side profile showing the rest pose we are asking for. Drawn with plain views so
 *  the app needs no drawing library and runs in Expo Go unmodified. */
function PoseFigure({ hand }) {
  const flip = hand === 'left' ? -1 : 1;
  return (
    <View style={s.fig}>
      <View style={[s.figInner, { transform: [{ scaleX: flip }] }]}>
        <View style={s.head} />
        <View style={s.torso} />
        <View style={s.hip} />
        <View style={s.legF} />
        <View style={s.legB} />
        <View style={s.arm} />
        {/* the phone lies along its long edge, top edge pointing forward */}
        <View style={s.phone}>
          <View style={s.phoneScreen} />
          <View style={s.phoneTop} />
        </View>
        <View style={s.fwdArrow} />
        <View style={s.hipLine} />
      </View>
      <Text style={s.figCap}>top edge points down</Text>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: '#0e1418' },
  scroll: { padding: 22, paddingTop: 64, paddingBottom: 48 },
  h1: { color: '#eef3f7', fontSize: 26, fontWeight: '700' },
  sub: { color: '#8b96a2', fontSize: 13, marginTop: 4, marginBottom: 18 },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  status: { color: '#c3ccd5', fontSize: 13 },
  label: { color: '#8b96a2', fontSize: 12, marginBottom: 5, textTransform: 'uppercase',
           letterSpacing: 1 },
  input: { backgroundColor: '#18222a', color: '#eef3f7', borderRadius: 9, padding: 13,
           fontSize: 16, borderWidth: 1, borderColor: '#243039' },
  btn: { backgroundColor: '#1f6f4a', borderRadius: 9, padding: 14, alignItems: 'center',
         marginTop: 10 },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  panel: { backgroundColor: '#141d24', borderRadius: 13, padding: 18 },
  panelHint: { color: '#8b96a2', fontSize: 11.5, lineHeight: 16.5, marginTop: 12 },
  big: { color: '#fff', fontSize: 84, fontWeight: '800' },
  cap: { color: '#8b96a2', fontSize: 11, letterSpacing: 1.4, textTransform: 'uppercase' },
  metric: { color: '#9fb0bf', fontSize: 13, marginTop: 12, fontVariant: ['tabular-nums'] },
  barTrack: { height: 7, backgroundColor: '#22303a', borderRadius: 4, width: '100%',
              marginTop: 12, overflow: 'hidden' },
  barFill: { height: 7, backgroundColor: '#3fd08a' },
  note: { color: '#6c7883', fontSize: 11.5, lineHeight: 17, marginTop: 14 },
  stepRow: { flexDirection: 'row', alignItems: 'center', marginTop: 22, marginBottom: 9 },
  step: { color: '#cfd8e2', fontSize: 13.5, fontWeight: '700' },
  num: { width: 21, height: 21, borderRadius: 11, backgroundColor: '#22303a',
         alignItems: 'center', justifyContent: 'center', marginRight: 9 },
  numOn: { backgroundColor: '#1f6f4a' },
  numGhost: { width: 21, marginRight: 9 },
  numTxt: { color: '#8b96a2', fontSize: 11, fontWeight: '700' },
  numTxtOn: { color: '#fff' },
  handRow: { flexDirection: 'row', gap: 10 },
  handBtn: { flex: 1, paddingVertical: 13, borderRadius: 9, backgroundColor: '#18222a',
             borderWidth: 1, borderColor: '#243039', alignItems: 'center' },
  handBtnOn: { backgroundColor: '#15392a', borderColor: '#3fd08a' },
  handTxt: { color: '#9fb0bf', fontSize: 15, fontWeight: '600' },
  handTxtOn: { color: '#7ff0b4' },
  calCard: { flexDirection: 'row', backgroundColor: '#141d24', borderRadius: 13,
             padding: 14, gap: 14 },
  calRight: { flex: 1 },
  calHead: { color: '#eef3f7', fontSize: 13.5, fontWeight: '700', marginBottom: 5 },
  calBody: { color: '#8b96a2', fontSize: 11.5, lineHeight: 16.5 },
  calBtn: { backgroundColor: '#1f6f4a', borderRadius: 8, paddingVertical: 11,
            alignItems: 'center', marginTop: 11 },
  calBtnBusy: { backgroundColor: '#2d4a3c' },
  calBtnOff: { backgroundColor: '#17222a', borderWidth: 1, borderColor: '#243039' },
  poseHead: { color: '#cfd8e2', fontSize: 13, fontWeight: '700', marginTop: 18, marginBottom: 7 },
  poseOff: { opacity: 0.4 },
  aimBox: { backgroundColor: '#141d24', borderRadius: 10, padding: 13, marginTop: 4 },
  aimTxt: { color: '#e0a040', fontSize: 13, fontWeight: '600' },
  calOk: { color: '#7ff0b4', fontSize: 11.5, marginTop: 10, lineHeight: 16 },

  startBtn: { backgroundColor: '#2f8f5f', borderRadius: 11, paddingVertical: 18,
              alignItems: 'center', marginTop: 26 },
  startBtnOff: { backgroundColor: '#17222a', borderWidth: 1, borderColor: '#243039' },
  startTxt: { color: '#fff', fontWeight: '800', fontSize: 17 },
  startTxtOff: { color: '#5f6b76', fontWeight: '600', fontSize: 14 },

  alertCard: { backgroundColor: '#2a1618', borderRadius: 11, padding: 14, marginTop: 10,
               borderWidth: 1, borderColor: '#5e2a2e' },
  alertTitle: { color: '#ff9b9b', fontSize: 14, fontWeight: '700' },
  alertBody: { color: '#c7a3a6', fontSize: 12, lineHeight: 17, marginTop: 4 },

  liveTop: { flexDirection: 'row', alignItems: 'center', paddingTop: 64, paddingHorizontal: 22 },
  liveBody: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 30 },
  liveNote: { color: '#6c7883', fontSize: 12, lineHeight: 18, marginTop: 26,
              textAlign: 'center' },
  stopBtn: { backgroundColor: '#3a1f22', borderRadius: 11, paddingVertical: 16,
             alignItems: 'center', marginHorizontal: 22, marginBottom: 40,
             borderWidth: 1, borderColor: '#5e2a2e' },

  fig: { width: 96, alignItems: 'center' },
  figInner: { width: 86, height: 160 },
  figCap: { color: '#6c7883', fontSize: 10, marginTop: 2 },
  head:  { position: 'absolute', left: 34, top: 2, width: 17, height: 17,
           borderRadius: 9, backgroundColor: '#5d6b78' },
  torso: { position: 'absolute', left: 41, top: 20, width: 4, height: 48,
           backgroundColor: '#5d6b78', borderRadius: 2 },
  hip:   { position: 'absolute', left: 33, top: 66, width: 20, height: 4,
           backgroundColor: '#5d6b78', borderRadius: 2 },
  legF:  { position: 'absolute', left: 36, top: 68, width: 4, height: 50,
           backgroundColor: '#48545f', borderRadius: 2,
           transform: [{ rotate: '7deg' }] },
  legB:  { position: 'absolute', left: 47, top: 68, width: 4, height: 50,
           backgroundColor: '#48545f', borderRadius: 2,
           transform: [{ rotate: '-7deg' }] },
  arm:   { position: 'absolute', left: 54, top: 24, width: 4, height: 50,
           backgroundColor: '#8a97a4', borderRadius: 2,
           transform: [{ rotate: '-9deg' }] },
  phone: { position: 'absolute', left: 51, top: 72, width: 13, height: 30,
           borderRadius: 3, backgroundColor: '#eef3f7', borderWidth: 1,
           borderColor: '#9fb0bf', alignItems: 'center', justifyContent: 'center' },
  phoneScreen: { width: 8, height: 21, borderRadius: 1.5, backgroundColor: '#3fd08a' },
  // the top edge, at the bottom: the racket head grows downward out of it
  phoneTop: { position: 'absolute', left: 1, right: 1, bottom: 1, height: 3,
              borderRadius: 2, backgroundColor: '#1f6f4a' },
  fwdArrow: { position: 'absolute', left: 54, top: 106, width: 5, height: 7,
              borderLeftWidth: 4, borderRightWidth: 4, borderTopWidth: 7,
              borderLeftColor: 'transparent', borderRightColor: 'transparent',
              borderTopColor: '#3fd08a', borderBottomWidth: 0 },
  hipLine: { position: 'absolute', left: 20, top: 74, width: 60, height: 1,
             backgroundColor: '#3a4650' },

  /* the wizard */
  page: { flex: 1, backgroundColor: '#0e1418', paddingTop: 58 },
  pageBody: { padding: 22, paddingBottom: 30 },
  crumbs: { flexDirection: 'row', gap: 6, paddingHorizontal: 22, marginBottom: 6 },
  crumb: { flex: 1, paddingVertical: 6, borderRadius: 6, backgroundColor: '#161f27',
           alignItems: 'center' },
  crumbDone: { backgroundColor: '#15392a' },
  crumbOn: { backgroundColor: '#1f6f4a' },
  crumbTxt: { color: '#6c7883', fontSize: 10.5, fontWeight: '700',
              letterSpacing: .6, textTransform: 'uppercase' },
  crumbTxtOn: { color: '#fff' },
  backBtn: { paddingVertical: 15, alignItems: 'center', marginBottom: 26 },
  backBtnWide: { flex: 1, paddingVertical: 15, alignItems: 'center', borderRadius: 10,
                 borderWidth: 1, borderColor: '#243039' },
  backTxt: { color: '#8b96a2', fontSize: 14, fontWeight: '600' },
  handBig: { flex: 1, paddingVertical: 34, borderRadius: 12, backgroundColor: '#18222a',
             borderWidth: 1, borderColor: '#243039', alignItems: 'center' },
  em: { color: '#cfd8e2', fontWeight: '700' },

  /* the connect page: few things, each big enough to read at arm's length */
  title: { color: '#eef3f7', fontSize: 30, fontWeight: '800', letterSpacing: -0.4,
           marginTop: 8, marginBottom: 22 },
  state: { borderWidth: 1.5, borderRadius: 14, padding: 18, backgroundColor: '#121c25',
           marginBottom: 30 },
  stateRow: { flexDirection: 'row', alignItems: 'center' },
  bigDot: { width: 14, height: 14, borderRadius: 7, marginRight: 11 },
  stateHead: { fontSize: 21, fontWeight: '700' },
  stateSay: { color: '#9fb0bf', fontSize: 14, lineHeight: 21, marginTop: 9 },
  fieldLabel: { color: '#8b96a2', fontSize: 12, marginBottom: 7,
                textTransform: 'uppercase', letterSpacing: 1 },
  inputOff: { opacity: 0.45 },
  bigBtn: { backgroundColor: '#2f8f5f', borderRadius: 12, paddingVertical: 19,
            alignItems: 'center', marginTop: 16 },
  bigBtnBusy: { backgroundColor: '#1b2730', borderWidth: 1, borderColor: '#2b3c4c' },
  bigBtnDone: { backgroundColor: '#1b2e25', borderWidth: 1, borderColor: '#2f8f5f' },
  bigBtnTxt: { color: '#fff', fontWeight: '800', fontSize: 19 },
  bigBtnTxtBusy: { color: '#7e8a95' },
  build: { color: '#4a545e', fontSize: 11, marginTop: 22, textAlign: 'center',
           letterSpacing: 0.6 },
  warnNote: { color: '#e0a040', fontSize: 12, lineHeight: 18, marginTop: 14 },

  /* the start page: one thing on it */
  readyBody: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 30 },
  goBtn: { width: 210, height: 210, borderRadius: 105, backgroundColor: '#2f8f5f',
           alignItems: 'center', justifyContent: 'center' },
  goBtnOff: { backgroundColor: '#17222a', borderWidth: 1, borderColor: '#243039' },
  goTxt: { color: '#fff', fontSize: 38, fontWeight: '800', letterSpacing: .5 },
  goTxtOff: { color: '#4d5964' },
  readyNote: { color: '#8b96a2', fontSize: 13, lineHeight: 19, marginTop: 30,
               textAlign: 'center' },
  readyActs: { flexDirection: 'row', gap: 12, paddingHorizontal: 22, marginBottom: 40 },

  /* the bench screen */
  benchTop: { paddingTop: 72, paddingHorizontal: 26 },
  benchStep: { color: '#8b96a2', fontSize: 12, letterSpacing: 1.4,
               textTransform: 'uppercase', fontWeight: '700' },
  benchName: { color: '#eef3f7', fontSize: 34, fontWeight: '800', marginTop: 6,
               letterSpacing: -0.5 },
  benchSay: { color: '#9fb0bf', fontSize: 15, lineHeight: 22, marginTop: 12 },
  benchBtn: { flex: 1, marginHorizontal: 26, marginTop: 28, borderRadius: 22,
              alignItems: 'center', justifyContent: 'center' },
  benchBtnTxt: { color: '#fff', fontSize: 64, fontWeight: '800', letterSpacing: -1 },
  benchSub: { color: '#8b96a2', fontSize: 14, textAlign: 'center',
              marginTop: 16, marginBottom: 44, paddingHorizontal: 26 },
});
