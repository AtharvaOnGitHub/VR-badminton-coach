// One log, everywhere.
//
// Everything that has gone wrong in this project has gone wrong silently: a page
// that threw before it told anyone, a phone on a stale bundle, a tab that armed
// nothing. Each took a round of "nothing happened" to find, because nothing
// anywhere said what it had just done.
//
// So every part now writes here. The court writes directly; the phone writes over
// the relay; the relay writes the lot to a file. A line is a time, a source, a
// level and a message, and anything extra travels as data rather than as prose,
// so it can be read by a person or picked apart by a script.

const RING = 500;            // lines kept in memory, oldest dropped
const lines = [];
const listeners = new Set();
let sink = null;             // set to a function to forward lines off the page

const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(7);

function write(level, source, msg, data) {
  const line = { at: Date.now(), t: stamp(), level, source, msg, data };
  lines.push(line);
  if (lines.length > RING) lines.shift();
  const text = `${line.t} ${level.padEnd(5)} ${source.padEnd(7)} ${msg}`
             + (data === undefined ? '' : '  ' + safe(data));
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(text);
  for (const f of listeners) { try { f(line); } catch {} }
  if (sink) { try { sink(line); } catch {} }
  return line;
}

const safe = (d) => {
  try { return typeof d === 'string' ? d : JSON.stringify(d); }
  catch { return '[unserialisable]'; }
};

/** A logger bound to one part of the system. */
export function logger(source) {
  return {
    info:  (msg, data) => write('info', source, msg, data),
    warn:  (msg, data) => write('warn', source, msg, data),
    error: (msg, data) => write('error', source, msg, data),
    /** Only written when verbose logging is on, for things that happen per frame. */
    trace: (msg, data) => { if (verbose) write('trace', source, msg, data); },
  };
}

let verbose = false;
export const setVerbose = (on) => { verbose = !!on; };
export const isVerbose = () => verbose;

export const onLine = (f) => { listeners.add(f); return () => listeners.delete(f); };
export const setSink = (f) => { sink = f; };
export const recent = (n = RING) => lines.slice(-n);

/** The whole log as text, for pasting into a message. */
export const asText = () => lines.map(l =>
  `${l.t} ${l.level.padEnd(5)} ${l.source.padEnd(7)} ${l.msg}`
  + (l.data === undefined ? '' : '  ' + safe(l.data))).join('\n');
