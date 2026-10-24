// Local development: room server (INSECURE dev mode, localhost only) + Vite dev server.
//
//   npm run dev            server on 127.0.0.1:8787, client on http://127.0.0.1:5173
//
// Open two tabs:  http://127.0.0.1:5173/?user=alice   and   http://127.0.0.1:5173/?user=bob
// Vite proxies /api and /ws to the server, so the client uses relative URLs exactly like it
// will behind the Discord proxy.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));

const serverPort = process.env.HOD1_SERVER_PORT ?? '8787';
const tsxCli = require.resolve('tsx/cli');
const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');

const children = [];
let exiting = false;

function run(name, args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
  children.push(child);
  child.on('exit', (code, signal) => {
    if (exiting) return;
    console.error(`[dev] ${name} exited (${signal ?? code}); stopping the rest`);
    shutdown(code ?? 1);
  });
  return child;
}

function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('[dev] INSECURE dev mode: Discord checks are bypassed; the server only listens on 127.0.0.1');
run('server', [tsxCli, 'watch', 'src/index.ts'], path.join(root, 'server'), {
  HOD1_DEV: '1',
  HOST: '127.0.0.1',
  PORT: serverPort,
});
run('client', [viteBin], path.join(root, 'client'), { HOD1_SERVER_PORT: serverPort });
