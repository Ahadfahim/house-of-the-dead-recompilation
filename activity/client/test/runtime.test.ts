import { describe, expect, it } from 'vitest';
import { AIM_MAX, NEUTRAL_INPUT } from '@hod1/shared';
import { SLOT_COLORS, SlotOverlay } from '../src/overlay/crosshair';
import { findEntry, isDirectoryHandle, walkSource } from '../src/runtime/source';
import type { RuntimeSource } from '../src/runtime/types';

function fakeFile(name: string, relativePath?: string): File {
  const file = new File([name], name);
  if (relativePath !== undefined) Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

function fakeFileList(files: File[]): FileList {
  const list: Record<number | string, unknown> = { length: files.length };
  files.forEach((f, i) => (list[i] = f));
  return list as unknown as FileList;
}

interface FakeDir {
  kind: 'directory';
  name: string;
  values(): AsyncGenerator<unknown>;
}
type FakeNode = { kind: 'file'; name: string } | FakeDir;

function fakeDir(name: string, children: FakeNode[]): FakeDir {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const child of children) {
        if (child.kind === 'directory') yield child;
        else yield { ...child, getFile: async () => fakeFile(child.name) };
      }
    },
  };
}

async function listPaths(source: RuntimeSource): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of walkSource(source)) paths.push(entry.path);
  return paths;
}

describe('runtime source (directory handle or FileList)', () => {
  const handle = fakeDir('HOD1', [
    { kind: 'file', name: 'game.exe' },
    fakeDir('data', [
      { kind: 'file', name: 'Stage1.PAK' },
      fakeDir('sound', [{ kind: 'file', name: 'bgm.wav' }]),
    ]),
  ]) as unknown as FileSystemDirectoryHandle;

  const list = fakeFileList([
    fakeFile('game.exe', 'HOD1/game.exe'),
    fakeFile('Stage1.PAK', 'HOD1/data/Stage1.PAK'),
    fakeFile('bgm.wav', 'HOD1/data/sound/bgm.wav'),
  ]);

  it('recognises directory handles by shape, not by DOM class', () => {
    expect(isDirectoryHandle(handle)).toBe(true);
    expect(isDirectoryHandle(list)).toBe(false);
  });

  it('yields the same relative paths for both source kinds', async () => {
    const expected = ['game.exe', 'data/Stage1.PAK', 'data/sound/bgm.wav'];
    expect((await listPaths(handle)).sort()).toEqual([...expected].sort());
    expect((await listPaths(list)).sort()).toEqual([...expected].sort());
  });

  it('falls back to the bare file name when a FileList has no relative paths', async () => {
    expect(await listPaths(fakeFileList([fakeFile('a.bin'), fakeFile('b.bin')]))).toEqual(['a.bin', 'b.bin']);
  });

  it('finds files case-insensitively and reads them lazily', async () => {
    for (const source of [handle, list]) {
      const entry = await findEntry(source, 'DATA/stage1.pak');
      expect(entry?.path).toBe('data/Stage1.PAK');
      expect((await entry!.getFile()).name).toBe('Stage1.PAK');
      expect(await findEntry(source, 'missing.bin')).toBeNull();
    }
  });

  it('handles an empty FileList', async () => {
    expect(await listPaths(fakeFileList([]))).toEqual([]);
  });
});

/** Records every canvas call; property assignments are accepted and ignored. */
function recordingContext(): { ctx: CanvasRenderingContext2D; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const ctx = new Proxy(
    {},
    {
      get: (_t, prop) => (...args: unknown[]) => {
        calls.push([String(prop), ...args]);
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('host crosshair overlay hook painter', () => {
  const centers = (calls: Array<[string, ...unknown[]]>): Array<[unknown, unknown]> =>
    calls.filter((c) => c[0] === 'arc' && c[3] !== undefined && c[3] !== 0 && c[1] !== undefined).map((c) => [c[1], c[2]]);

  it('draws nothing until a slot is active, then one crosshair per active slot at its aim', () => {
    const overlay = new SlotOverlay();
    const empty = recordingContext();
    overlay.paint(empty.ctx, 640, 480);
    expect(empty.calls.filter((c) => c[0] === 'arc')).toHaveLength(0);

    overlay.setActive(1, true);
    overlay.setInput(1, { ...NEUTRAL_INPUT, aimX: 0, aimY: AIM_MAX });
    const one = recordingContext();
    overlay.paint(one.ctx, 640, 480);
    const first = centers(one.calls)[0]!;
    expect(first).toEqual([0, 480]);

    overlay.setActive(2, true);
    overlay.setInput(2, { ...NEUTRAL_INPUT, aimX: AIM_MAX, aimY: 0, trigger: true });
    const both = recordingContext();
    overlay.paint(both.ctx, 640, 480);
    const points = centers(both.calls).map((p) => JSON.stringify(p));
    expect(points).toContain(JSON.stringify([0, 480]));
    expect(points).toContain(JSON.stringify([640, 0]));
  });

  it('uses distinct per-slot colours and can be handed over as a plain painter function', () => {
    expect(SLOT_COLORS[1]).not.toBe(SLOT_COLORS[2]);
    const overlay = new SlotOverlay();
    const painter = overlay.paint; // detached, as the runtime hook will call it
    overlay.setActive(2, true);
    const { ctx, calls } = recordingContext();
    painter(ctx, 1280, 720);
    expect(calls.some((c) => c[0] === 'arc')).toBe(true);
    expect(overlay.isActive(1)).toBe(false);
    expect(overlay.isActive(2)).toBe(true);
  });
});
