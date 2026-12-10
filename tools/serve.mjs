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

createServer(async (req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  let p = join(root, normalize(url).replace(/^(\.\.[/\\])+/, ''));
  try {
    if ((await stat(p)).isDirectory()) p = join(p, 'index.html');
    const body = await readFile(p);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(p)] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
  }
}).listen(port, () => console.log(`serving ${root} on :${port}, nothing cached`));
