// A quiet bed, written to length. Sparse on purpose: it sits under a voice.
import { writeFileSync } from 'fs';
const SR = 44100, DUR = Number(process.argv[2] || 163), N = Math.round(SR * DUR);
const out = new Float32Array(N);

const note = f => f;
const A = 110, C = 130.81, E = 164.81, F = 174.61, G = 196.00, B = 123.47, D = 146.83;
// Am  F  C  G, eight seconds each
const prog = [[A, C*2, E*2], [F, A*2, C*4], [C, E*2, G*2], [G, B*2, D*4]];
const BAR = 8;

const soft = x => Math.tanh(x * 1.6) * 0.62;

for (let i = 0; i < N; i++) {
  const t = i / SR;
  const chord = prog[Math.floor(t / BAR) % prog.length];
  const inBar = (t % BAR) / BAR;
  // slow swell across each bar
  const swell = 0.55 + 0.45 * Math.sin(Math.PI * inBar);
  let v = 0;
  chord.forEach((f, k) => {
    const det = 1 + (k - 1) * 0.0012;                 // gentle detune for width
    v += Math.sin(2 * Math.PI * f * det * t) * (0.34 / (k + 1.2));
    v += Math.sin(2 * Math.PI * f * 2 * det * t) * (0.07 / (k + 2));
  });
  // a sub, felt rather than heard
  v += Math.sin(2 * Math.PI * (chord[0] / 2) * t) * 0.18;
  // a soft pulse on the half bar, so it moves without being a drum track
  const beat = (t % 2);
  if (beat < 0.22) {
    const env = Math.exp(-beat * 26);
    v += Math.sin(2 * Math.PI * 58 * t) * env * 0.34;
  }
  // air
  v += (Math.random() * 2 - 1) * 0.006;
  out[i] = soft(v * swell);
}

// one-pole low pass, twice, to take the edge off
let p = 0; const a = 0.16;
for (let i = 0; i < N; i++) { p += a * (out[i] - p); out[i] = p; }
p = 0; for (let i = 0; i < N; i++) { p += a * (out[i] - p); out[i] = p; }

// fade in and out
const fin = SR * 2, fout = SR * 5;
for (let i = 0; i < fin; i++) out[i] *= i / fin;
for (let i = 0; i < fout; i++) out[N - 1 - i] *= i / fout;

const buf = Buffer.alloc(44 + N * 2);
buf.write('RIFF', 0); buf.writeUInt32LE(36 + N * 2, 4); buf.write('WAVE', 8);
buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28);
buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
buf.write('data', 36); buf.writeUInt32LE(N * 2, 40);
for (let i = 0; i < N; i++)
  buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[i] * 26000))), 44 + i * 2);
writeFileSync(process.argv[3], buf);
console.log('  bed written,', DUR, 's');
