// Shared by christmas.spec.mjs and christmas-balance.spec.mjs: a tiny static server for website/ and the browser.
import path from 'node:path';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const site = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'website');
let pw = null;
try { pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright'); } catch { /* skipped */ }
export const chromium = pw && (pw.chromium || pw.default?.chromium);
export const skipReason = chromium ? false : 'playwright module not found (set PLAYWRIGHT_MODULE)';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
export async function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let f = path.join(site, p);
    if (!path.extname(f) && fs.existsSync(f + '.html')) f += '.html';     // Cloudflare Pages pretty URLs
    if (!f.startsWith(site) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://localhost:${server.address().port}/` };
}
export const WORKER = 'https://tadaboo-orders.bsharma-04.workers.dev';
