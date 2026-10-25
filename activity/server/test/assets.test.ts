import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isSafeAssetPath, parseAssetManifest } from '@hod1/shared';
import { GamePackError, loadGamePack } from '../src/assets';
import { loadConfig } from '../src/config';
import { silentLogger } from '../src/logger';
import { startServer, type RunningServer } from '../src/server';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'prepare-game-assets.mjs');
const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

let tmp: string;
let source: string;
let pack: string;
const servers: RunningServer[] = [];

function write(root: string, rel: string, data: string | Buffer): void {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function prepare(src: string, out: string): string {
  return execFileSync(process.execPath, [script, '--source', src, '--out', out], { encoding: 'utf8', stdio: 'pipe' });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hod1-assets-test-'));
  source = path.join(tmp, 'source');
  pack = path.join(tmp, 'pack');
  write(source, 'THOTD.EXE', 'fake-exe-bytes');
  write(source, 'GAMEBIOS.DLL', 'fake-dll');
  write(source, 'THOTD.CFG', 'cfg');
  write(source, 'ART/STAGE1/DATA.VMC', Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251)));
  write(source, 'Music/Track02.ogg', 'ogg');
  // Must never reach the pack:
  write(source, 'WGAMECFG.EXE', 'setup tool');
  write(source, 'DxWnd/dxwnd.exe', 'wrapper');
  write(source, 'DxWnd/dxwnd.ini', 'wrapper ini');
  write(source, 'Thumbs.db', 'junk');
  write(source, '.hidden', 'dot');
  // A secret next to the pack that no route may reach:
  write(tmp, 'secret.txt', 'top secret');
  prepare(source, pack);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
});

async function serve(env: Record<string, string>): Promise<string> {
  const config = loadConfig({ HOD1_DEV: '1', PORT: '0', ...env });
  const server = await startServer(config, { logger: silentLogger });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

/** Raw HTTP so dot-segments and odd encodings reach the server exactly as written. */
function rawGet(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => (data += chunk.toString('latin1')));
    socket.on('error', reject);
    socket.on('close', () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0);
      resolve({ status, body: data.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
    });
  });
}

describe('prepare-game-assets', () => {
  it('lists only game files, with hashes, and no host paths', () => {
    const manifest = parseAssetManifest(JSON.parse(fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8')));
    expect(manifest.files.map((f) => f.path).sort()).toEqual(
      ['ART/STAGE1/DATA.VMC', 'GAMEBIOS.DLL', 'Music/Track02.ogg', 'THOTD.CFG', 'THOTD.EXE'].sort(),
    );
    const exe = manifest.files.find((f) => f.path === 'THOTD.EXE')!;
    expect(exe.sha256).toBe(sha('fake-exe-bytes'));
    expect(exe.size).toBe(14);
    const text = fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8');
    expect(text).not.toContain(tmp.replace(/\\/g, '\\\\'));
    expect(text).not.toContain(path.basename(tmp));
    expect(fs.existsSync(path.join(pack, 'files', 'DxWnd'))).toBe(false);
    expect(fs.existsSync(path.join(pack, 'files', 'WGAMECFG.EXE'))).toBe(false);
  });

  it('is deterministic and does not delete when re-run over an existing pack', () => {
    const before = JSON.parse(fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8')) as { version: string };
    write(pack, 'files/stale.bin', 'left alone');
    prepare(source, pack);
    const after = JSON.parse(fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8')) as { version: string };
    expect(after.version).toBe(before.version);
    expect(fs.existsSync(path.join(pack, 'files', 'stale.bin'))).toBe(true);
    expect(loadGamePack(pack).resolve('stale.bin')).toBeNull();
  });

  it('refuses an output directory that is not empty or an existing pack', () => {
    const other = path.join(tmp, 'not-a-pack');
    write(other, 'precious.txt', 'keep');
    expect(() => prepare(source, other)).toThrow();
    expect(fs.readFileSync(path.join(other, 'precious.txt'), 'utf8')).toBe('keep');
  });

  it('refuses an output inside the repository', () => {
    const repoInside = path.resolve(path.dirname(script), '..', 'pack-should-not-exist');
    expect(() => prepare(source, repoInside)).toThrow();
    expect(fs.existsSync(repoInside)).toBe(false);
  });

  it('refuses a source folder without THOTD.EXE', () => {
    const empty = path.join(tmp, 'no-exe');
    write(empty, 'GAMEBIOS.DLL', 'x');
    expect(() => prepare(empty, path.join(tmp, 'pack-no-exe'))).toThrow();
  });
});

describe('manifest and path validation', () => {
  it.each(['../x', 'a/../b', '/abs', 'a//b', 'a\\b', 'C:/x', '.hidden', 'DxWnd/a.dll', 'dir/OTHER.EXE', 'WGAMECFG.EXE', 'a/', '', 'x '])(
    'rejects unsafe path %j',
    (p) => {
      expect(isSafeAssetPath(p)).toBe(false);
    },
  );

  it.each(['THOTD.EXE', 'GAMEBIOS.DLL', 'Music/Track02.ogg', 'ART/STAGE1/CREATURE/BIGGER.VMC'])('accepts %s', (p) => {
    expect(isSafeAssetPath(p)).toBe(true);
  });

  it('rejects manifests with duplicate, oversized-total or missing-required entries', () => {
    const good = JSON.parse(fs.readFileSync(path.join(pack, 'manifest.json'), 'utf8')) as Record<string, unknown> & {
      totalBytes: number;
      files: { path: string; size: number; sha256: string }[];
    };
    expect(() => parseAssetManifest({ ...good, files: [...good.files, { ...good.files[0]!, path: good.files[0]!.path.toLowerCase() }] })).toThrow();
    expect(() => parseAssetManifest({ ...good, totalBytes: good.totalBytes + 1 })).toThrow(/totalBytes/);
    expect(() => parseAssetManifest({ ...good, files: good.files.filter((f) => f.path !== 'THOTD.EXE'), totalBytes: good.totalBytes - 14 })).toThrow(/THOTD\.EXE/);
    expect(() => parseAssetManifest({ ...good, schema: 2 })).toThrow(/schema/);
  });
});

describe('loadGamePack', () => {
  it('detects a file whose size drifted from the manifest, without leaking the pack path', () => {
    const copy = path.join(tmp, 'pack-drift');
    fs.cpSync(pack, copy, { recursive: true });
    fs.appendFileSync(path.join(copy, 'files', 'THOTD.CFG'), 'extra');
    try {
      loadGamePack(copy);
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(GamePackError);
      expect((error as Error).message).toContain('THOTD.CFG');
      expect((error as Error).message).not.toContain(copy);
    }
  });

  it('refuses a manifest that lists a path outside the pack', () => {
    const copy = path.join(tmp, 'pack-evil');
    fs.cpSync(pack, copy, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(copy, 'manifest.json'), 'utf8')) as { files: { path: string }[] };
    manifest.files[0]!.path = '../secret.txt';
    fs.writeFileSync(path.join(copy, 'manifest.json'), JSON.stringify(manifest));
    expect(() => loadGamePack(copy)).toThrow(GamePackError);
  });

  it('refuses symlinks inside the pack', () => {
    const copy = path.join(tmp, 'pack-link');
    fs.cpSync(pack, copy, { recursive: true });
    const target = path.join(copy, 'files', 'THOTD.CFG');
    fs.rmSync(target);
    try {
      fs.symlinkSync(path.join(tmp, 'secret.txt'), target);
    } catch {
      return; // symlinks need privileges on some platforms; the lstat check is covered elsewhere
    }
    expect(() => loadGamePack(copy)).toThrow(GamePackError);
  });
});

describe('/api/game-assets', () => {
  it('serves the manifest and files byte for byte, with private revalidated caching', async () => {
    const base = await serve({ HOD1_GAME_PACK_DIR: pack });
    const manifestResponse = await fetch(`${base}/api/game-assets/manifest`);
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.headers.get('cache-control')).toBe('private, no-cache');
    const manifest = parseAssetManifest(await manifestResponse.json());

    for (const file of manifest.files) {
      const url = `${base}/api/game-assets/v/${manifest.version}/${file.path.split('/').map(encodeURIComponent).join('/')}`;
      const response = await fetch(url);
      expect(response.status, file.path).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-cache');
      expect(response.headers.get('vary')).toBe('Authorization');
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.length).toBe(file.size);
      expect(sha(body)).toBe(file.sha256);
    }
  });

  it('supports byte ranges', async () => {
    const base = await serve({ HOD1_GAME_PACK_DIR: pack });
    const { version } = (await (await fetch(`${base}/api/game-assets/manifest`)).json()) as { version: string };
    const response = await fetch(`${base}/api/game-assets/v/${version}/THOTD.EXE`, { headers: { Range: 'bytes=5-8' } });
    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('exe-');
  });

  it('answers a clear error when no pack is configured', async () => {
    const base = await serve({});
    const response = await fetch(`${base}/api/game-assets/manifest`);
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: string }).error).toBe('game_assets_not_configured');
    expect((await fetch(`${base}/api/game-assets/v/${'a'.repeat(32)}/THOTD.EXE`)).status).toBe(404);
  });

  it('disables the routes with 503 when the pack is broken, without leaking paths', async () => {
    const copy = path.join(tmp, 'pack-broken');
    fs.cpSync(pack, copy, { recursive: true });
    fs.rmSync(path.join(copy, 'files', 'THOTD.CFG'));
    const base = await serve({ HOD1_GAME_PACK_DIR: copy });
    const response = await fetch(`${base}/api/game-assets/manifest`);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain('THOTD.CFG');
    expect(text).not.toContain(copy);
    expect(text).not.toContain(path.basename(tmp));
  });

  it('only serves manifest-listed files for the current version', async () => {
    write(pack, 'files/unlisted.bin', 'not in the manifest');
    const base = await serve({ HOD1_GAME_PACK_DIR: pack });
    const port = Number(new URL(base).port);
    const { version } = (await (await fetch(`${base}/api/game-assets/manifest`)).json()) as { version: string };
    const v = `/api/game-assets/v/${version}`;
    const hostile = [
      `${v}/unlisted.bin`,
      `${v}/manifest.json`,
      `${v}/../manifest.json`,
      `${v}/..%2fmanifest.json`,
      `${v}/%2e%2e/manifest.json`,
      `${v}/..%2f..%2fsecret.txt`,
      `${v}/ART%2fSTAGE1%2fDATA.VMC%00`,
      `${v}/..%5csecret.txt`,
      `${v}/ART\\STAGE1\\DATA.VMC`,
      `${v}/thotd.exe`, // exact-case allowlist
      `${v}/DxWnd/dxwnd.exe`,
      `${v}/WGAMECFG.EXE`,
      `${v}/`,
      `/api/game-assets/v/${'0'.repeat(32)}/THOTD.EXE`,
      `/api/game-assets/files/THOTD.EXE`,
      `/api/game-assets/`,
    ];
    for (const target of hostile) {
      const result = await rawGet(port, target);
      expect(result.status, target).toBeGreaterThanOrEqual(400);
      expect(result.body, target).not.toContain('top secret');
      expect(result.body, target).not.toContain('not in the manifest');
      expect(result.body, target).not.toContain('wrapper');
    }
  });
});
