#!/usr/bin/env node
// Static server for runtime/dist (the staged HOD1 runtime bundle).
//
//   node runtime/demo/serve.mjs [--port 8095] [--host 127.0.0.1] [--isolate] [--root runtime/dist]
//
// Default: no COOP/COEP, so the page is NOT cross-origin isolated, which is what a Discord
// Activity gets (no SharedArrayBuffer, berrry runs single-threaded). --isolate adds
// COOP same-origin + COEP require-corp + CORP same-origin to every response for the
// threaded comparison. Serves files only; there is no upload endpoint.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(value('--root', path.join(here, '..', 'dist')));
const port = Number(value('--port', '8095'));
const host = value('--host', '127.0.0.1');
const isolate = flag('--isolate');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

if (!fs.existsSync(path.join(root, 'berrry', 'index.html'))) {
  console.error(`serve: ${root} has no berrry/index.html; run scripts/build-runtime first`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (isolate) {
    headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
    headers['Cross-Origin-Resource-Policy'] = 'same-origin';
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, headers).end();
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400, headers).end();
    return;
  }
  if (pathname === '/') {
    res.writeHead(302, { ...headers, Location: '/demo/' }).end();
    return;
  }
  let file = path.resolve(root, '.' + pathname);
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403, headers).end();
    return;
  }
  if (pathname.endsWith('/')) file = path.join(file, 'index.html');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': st.size });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(file).pipe(res);
  });
});
server.listen(port, host, () => {
  console.log(`serve: http://${host}:${port}/demo/  root=${root}  ${isolate ? 'COOP/COEP (isolated)' : 'no COOP/COEP (not isolated, the Discord case)'}`);
});
