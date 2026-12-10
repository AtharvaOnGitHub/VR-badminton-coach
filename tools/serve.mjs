// A static server that never lets anything be cached.
//
// python3 -m http.server answers with Last-Modified and no cache directives, and
// a browser is entitled to keep an ES module from that. Two rounds of fixes were
// reported as "nothing changed" while the page was quietly running the old code,
// so nothing here may be cached, ever.
import { createServer } from 'http';
import { readFile, stat } from 'fs/promises';
import { extname, join, normalize } from 'path';

const port = Number(process.argv[2] || 4178);
const root = process.argv[3] || '.';
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.map': 'application/json', '.jsonl': 'text/plain', '.ttf': 'font/ttf',
};

/* Every module gets a fresh address on every run.
 *
 * no-store is not enough on its own. A browser that already holds a file from
 * an earlier response, served before these headers existed, may never ask for it
 * again, and you end up with a module graph where some files are new and some are
 * old. That is not hypothetical: a court with a new testbench.js and an old
 * racket.js called a function that the old one did not export, and the page died
 * on it. So the HTML and every import inside src/ carry ?v=<build>, which makes
 * the whole graph a different set of URLs whenever the build changes, and a
 * cached copy of the old one simply never gets asked for. */
const BUILD = process.env.BUILD || String(Date.now()).slice(-6);
const stamp = (body, p) => {
  let s = body.toString('utf8');
  if (p.endsWith('.html')) {
    s = s.replace(/(<script[^>]+src=")([^"]+\.js)(")/g, `$1$2?v=${BUILD}$3`);
    // the stylesheet too. Leaving it out is not a small gap: a court with new
    // markup and an old stylesheet rendered its instruction panel as unstyled
    // dark text on a dark court, which looks exactly like a panel that is not
    // there at all.
    s = s.replace(/(<link[^>]+href=")([^"]+\.(?:css|svg))(")/g, `$1$2?v=${BUILD}$3`);
    s = s.replace(/(<img[^>]+src=")([^"]+\.(?:svg|png))(")/g, `$1$2?v=${BUILD}$3`);
  } else {
    // relative imports inside the app's own modules
    s = s.replace(/(\bfrom\s+['"])(\.{1,2}\/[^'"]+?\.js)(['"])/g, `$1$2?v=${BUILD}$3`);
    s = s.replace(/(\bimport\s*\(\s*['"])(\.{1,2}\/[^'"]+?\.js)(['"])/g, `$1$2?v=${BUILD}$3`);
  }
  return Buffer.from(s, 'utf8');
};

createServer(async (req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  let p = join(root, normalize(url).replace(/^(\.\.[/\\])+/, ''));
  try {
    if ((await stat(p)).isDirectory()) p = join(p, 'index.html');
    let body = await readFile(p);
    const ext = extname(p);
    if (ext === '.html' || ext === '.js') body = stamp(body, p);
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'X-Build': BUILD,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
  }
}).listen(port, () => console.log(`serving ${root} on :${port}, nothing cached`));
