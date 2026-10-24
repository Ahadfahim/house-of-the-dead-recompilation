import type { RuntimeSource } from './types';

export interface SourceEntry {
  /** Path relative to the selected folder, using "/" separators. */
  path: string;
  getFile(): Promise<File>;
}

/** Duck-typed so it also works where the DOM interface objects do not exist (tests, workers). */
export function isDirectoryHandle(source: RuntimeSource): source is FileSystemDirectoryHandle {
  return (
    typeof source === 'object' &&
    source !== null &&
    (source as { kind?: unknown }).kind === 'directory' &&
    typeof (source as { values?: unknown }).values === 'function'
  );
}

/** An empty FileList, for runtimes (the fixture) that need no game files. */
export function emptyFileList(): FileList {
  try {
    return new DataTransfer().files;
  } catch {
    return [] as unknown as FileList;
  }
}

/**
 * Enumerate every file below the selected folder, whichever way it was selected.
 * For a FileList, paths come from webkitRelativePath with the top-level folder name stripped
 * so both source kinds yield the same relative paths.
 */
export async function* walkSource(source: RuntimeSource): AsyncGenerator<SourceEntry> {
  if (isDirectoryHandle(source)) {
    yield* walkDirectory(source, '');
    return;
  }
  for (let i = 0; i < source.length; i++) {
    const file = source[i];
    if (file === undefined) continue;
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
    const path = rel === '' ? file.name : rel.split('/').slice(1).join('/') || file.name;
    yield { path, getFile: () => Promise.resolve(file) };
  }
}

async function* walkDirectory(dir: FileSystemDirectoryHandle, prefix: string): AsyncGenerator<SourceEntry> {
  for await (const handle of dir.values()) {
    const path = prefix === '' ? handle.name : `${prefix}/${handle.name}`;
    if (handle.kind === 'directory') {
      yield* walkDirectory(handle as FileSystemDirectoryHandle, path);
    } else {
      yield { path, getFile: () => (handle as FileSystemFileHandle).getFile() };
    }
  }
}

/** Find one file by case-insensitive relative path. */
export async function findEntry(source: RuntimeSource, path: string): Promise<SourceEntry | null> {
  const wanted = path.toLowerCase();
  for await (const entry of walkSource(source)) {
    if (entry.path.toLowerCase() === wanted) return entry;
  }
  return null;
}

/**
 * Let the user choose their local game folder. Must be called from a user gesture.
 * Prefers the File System Access API and falls back to a webkitdirectory input.
 * Returns null if the user cancels.
 */
export async function pickGameFolder(): Promise<RuntimeSource | null> {
  const picker = (window as unknown as { showDirectoryPicker?: (o?: { mode?: string }) => Promise<FileSystemDirectoryHandle> })
    .showDirectoryPicker;
  if (typeof picker === 'function') {
    try {
      return await picker.call(window, { mode: 'read' });
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') return null;
      // Fall through to the input fallback (for example when blocked inside an iframe).
    }
  }
  return new Promise<FileList | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    (input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';
    input.style.pointerEvents = 'none';
    const done = (files: FileList | null): void => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(input.files !== null && input.files.length > 0 ? input.files : null), {
      once: true,
    });
    input.addEventListener('cancel', () => done(null), { once: true });
    document.body?.appendChild(input);
    input.click();
  });
}
