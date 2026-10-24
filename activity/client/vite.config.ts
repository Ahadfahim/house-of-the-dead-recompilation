import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPort = Number(process.env.HOD1_SERVER_PORT ?? process.env.PORT ?? 8787);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.fon': 'application/octet-stream',
  '.map': 'application/json; charset=utf-8',
};

function resolveRuntimeDistDir(): string {
  const envDir = process.env.HOD1_RUNTIME_DIST?.trim();
  if (envDir) return path.resolve(envDir);
  return path.resolve(here, '..', '..', 'runtime', 'dist');
}

function createRuntimeMiddleware() {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? '';
    let mountPrefix: '/runtime/berrry' | '/runtime/hod1' | null = null;
    let subdir: 'berrry' | 'hod1' | null = null;
    let defaultIndex = 'index.html';

    if (pathname === '/runtime/berrry' || pathname.startsWith('/runtime/berrry/')) {
      mountPrefix = '/runtime/berrry';
      subdir = 'berrry';
      defaultIndex = 'index.html';
    } else if (pathname === '/runtime/hod1' || pathname.startsWith('/runtime/hod1/')) {
      mountPrefix = '/runtime/hod1';
      subdir = 'hod1';
      defaultIndex = 'index.js';
    } else {
      next();
      return;
    }

    const baseDir = path.resolve(resolveRuntimeDistDir(), subdir);
    if (!fs.existsSync(baseDir)) {
      next();
      return;
    }

    let relPath = decodeURIComponent(pathname.slice(mountPrefix.length)).replace(/^\/+/, '');
    if (relPath === '' || relPath.endsWith('/')) {
      relPath = `${relPath}${defaultIndex}`;
    }
    const candidate = path.resolve(baseDir, relPath);
    const relToBase = path.relative(baseDir, candidate);
    if (relToBase.startsWith('..') || path.isAbsolute(relToBase)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      next();
      return;
    }

    const ext = path.extname(candidate).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (ext === '.html' || candidate.endsWith('build-info.js') || candidate.endsWith('BUILD.json')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    fs.createReadStream(candidate).pipe(res);
  };
}

function hod1RuntimePlugin(): Plugin {
  const middleware = createRuntimeMiddleware();
  return {
    name: 'hod1-runtime-static',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative asset URLs keep working whatever path the Discord proxy mounts the bundle at.
  base: './',
  plugins: [hod1RuntimePlugin()],
  define: {
    // Compile-time switch for the INSECURE dev identity fallback. On for `vite` (development
    // mode) or when a build is explicitly made with VITE_HOD1_DEV=1; off in normal builds.
    __HOD1_DEV__: JSON.stringify(mode === 'development' || process.env.VITE_HOD1_DEV === '1'),
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': `http://127.0.0.1:${serverPort}`,
      '/runtime': `http://127.0.0.1:${serverPort}`,
      '/ws': { target: `ws://127.0.0.1:${serverPort}`, ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
}));
