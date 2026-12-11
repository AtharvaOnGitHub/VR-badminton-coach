// Record real clips out of the running court, for the film.
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { readdir, rename, mkdir } from 'fs/promises';
import { join } from 'path';
const OUT = process.argv[2];
await mkdir(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const fromCourt = ([x,y,z]) => [-y,-z,x];
const between=(a,b)=>{const d=a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  if(d>0.99999)return[1,0,0,0]; if(d<-0.99999)return[0,1,0,0];
  const c=[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const q=[1+d,c[0],c[1],c[2]];const n=Math.hypot(...q);return q.map(v=>v/n);};
const qShaft=d=>between([0,1,0],fromCourt(d));

async function clip(name, w, h, body) {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport:{width:w,height:h},
    recordVideo:{ dir: OUT, size:{width:w,height:h} } });
  const p = await ctx.newPage();
  // the court alone, filling the frame: no header, no banner, no controls, no lobby
  await p.addInitScript(() => addEventListener('DOMContentLoaded', () => {
    const css = document.createElement('style');
    css.textContent = `header,#placeholder-banner,.bar,#keys,.hud-tl,.hud-tr,.hud-build,
      #crash,.lobby{display:none!important}
      main{max-width:none!important;padding:0!important;margin:0!important}
      #stagewrap{position:fixed;inset:0;z-index:5}
      .stage{height:100vh!important;border:0!important;border-radius:0!important}
      body{overflow:hidden}`;
    document.head.append(css);
  }));
  await p.goto('http://localhost:4178/?reps=1', { waitUntil:'networkidle' });
  await p.evaluate(() => { const l = document.querySelector('#lobby'); if (l) l.hidden = true;
    document.querySelector('.stage')?.classList.remove('lobbying'); });
  await sleep(1200);
  await body(p);
  await ctx.close(); await b.close();
  const f = (await readdir(OUT)).filter(x=>x.endsWith('.webm') && !x.startsWith('clip-')).sort().at(-1);
  if (f) await rename(join(OUT,f), join(OUT,`clip-${name}.webm`));
  console.log('  clip-' + name);
}

const W=1280,H=720;

// 1. a rally: feed, swing, land, in first person
await clip('rally', W, H, async (p) => {
  await p.evaluate(()=>{ document.querySelector('#lobby').hidden=true;
    document.querySelector('.stage').classList.remove('lobbying');
    window.shadow.sim.useFixedFeed(true); });
  for (const [delay,face,pw] of [[1500,-20,0.95],[1560,30,0.8],[1520,4,0.65]]) {
    await p.evaluate(async ({delay,face,pw})=>{ const s=window.shadow.sim;
      s.startRep(); await new Promise(r=>setTimeout(r,delay));
      s.swing({pitchDeg:face,yawDeg:0,power:pw,source:'film'});
      await new Promise(r=>setTimeout(r,1700)); }, {delay,face,pw});
  }
});

// 2. the same rally from the side, so the arc reads
await clip('arc', W, H, async (p) => {
  await p.evaluate(()=>{ document.querySelector('#lobby').hidden=true;
    document.querySelector('.stage').classList.remove('lobbying');
    window.shadow.sim.useFixedFeed(true); window.shadow.sim.setView('side'); });
  for (const [delay,face,pw] of [[1520,-22,0.95],[1540,34,0.8]]) {
    await p.evaluate(async ({delay,face,pw})=>{ const s=window.shadow.sim;
      s.startRep(); await new Promise(r=>setTimeout(r,delay));
      s.swing({pitchDeg:face,yawDeg:0,power:pw,source:'film'});
      await new Promise(r=>setTimeout(r,2000)); }, {delay,face,pw});
  }
});

// 3. a whiff, with the gap to where the stroke wanted to be
await clip('whiff', W, H, async (p) => {
  await p.evaluate(async ()=>{ document.querySelector('#lobby').hidden=true;
    document.querySelector('.stage').classList.remove('lobbying');
    const s=window.shadow.sim; s.useFixedFeed(true); s.setView('side'); s.startRep();
    await new Promise(r=>setTimeout(r,900));
    s.swing({pitchDeg:-10,yawDeg:0,power:0.8,source:'film'});
    await new Promise(r=>setTimeout(r,2600)); });
});
console.log('done');
