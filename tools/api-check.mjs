// Does every call actually exist?
//
// The court called racket.bench(...) while the browser was holding an older
// racket.js that did not export it, and the page died on an undefined function.
// A stale file caused that one, but the same shape of fault appears whenever a
// factory's returned object and its callers drift apart, and nothing in the
// project could see it: the modules parse, the page loads, and it only fails on
// the line that calls the missing thing.
//
// So this reads what each factory actually returns and checks every call against
// it, without running anything.
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = 'src';
const read = f => readFileSync(join(SRC, f), 'utf8');

/** Comments out, then strings out. In that order.
 *
 *  The other order does not work, and the first version of this check was quietly
 *  useless because of it: an apostrophe in a comment, "the player's thumb", opens
 *  a string as far as a naive scanner is concerned, and everything up to the next
 *  apostrophe disappears, calls included. */
function strip(src) {
  const noComments = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  return noComments.replace(/(['"`])(?:\\.|(?!\1)[^\\])*?\1/g, '""');
}

/** The property names on the object a factory returns. */
function exportsOf(file, factory) {
  const src = read(file);
  const at = src.indexOf(`export function ${factory}`);
  if (at < 0) throw new Error(`${factory} not found in ${file}`);
  // the last `return {` in the factory body is the public object
  const ret = src.lastIndexOf('\n  return {');
  if (ret < 0) throw new Error(`no returned object in ${file}`);
  let depth = 0, end = ret;
  for (let i = src.indexOf('{', ret); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) { end = i; break; } }
  }
  const body = src.slice(src.indexOf('{', ret) + 1, end);
  const names = new Set();
  // get x() {} / set x() {} / x() {} / x, / x: ...
  for (const m of body.matchAll(/(?:^|[\s,{])(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(/g))
    names.add(m[1]);
  for (const m of body.matchAll(/(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*(?:\(|:|,|$)/gm))
    if (!['get', 'set', 'return'].includes(m[1])) names.add(m[1]);
  return names;
}

/* `consumers` is explicit because the name alone is not enough: sim.js has its
   own local `racket`, which is the three.js group for the mesh, and it has
   nothing to do with the link to the phone. */
const TARGETS = [
  { name: 'racket', file: 'racket.js', factory: 'createRacket',
    consumers: ['app.js', 'testbench.js'] },
  { name: 'sim', file: 'sim.js', factory: 'createSim',
    consumers: ['app.js', 'testbench.js'] },
];

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${x ? '  — ' + x : ''}`); c ? pass++ : fail++; };

console.log('\nAPI: every call matches what the factory returns');

for (const { name, file, factory, consumers } of TARGETS) {
  const have = exportsOf(file, factory);
  const used = new Map();           // property -> files that use it
  for (const f of consumers) {
    const body = strip(read(f));
    for (const m of body.matchAll(new RegExp(`\\b${name}\\.([A-Za-z_$][\\w$]*)`, 'g'))) {
      if (!used.has(m[1])) used.set(m[1], new Set());
      used.get(m[1]).add(f);
    }
  }
  const missing = [...used.keys()].filter(k => !have.has(k));
  console.log(`  ${name}: ${have.size} exported, ${used.size} used`);
  ok(`every ${name}.x the court calls is exported by ${factory}`,
     missing.length === 0,
     missing.map(k => `${name}.${k} (used in ${[...used.get(k)].join(', ')})`).join('; '));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
