import type { RuntimeSource } from '../runtime/types';
import type { DownloadedFile } from './download';

/** Top-level folder name the files appear under, as in a webkitdirectory pick of the game folder. */
export const HOSTED_ROOT_NAME = 'HOD1';

/**
 * Present downloaded game files as the FileList the runtime already accepts for a folder pick:
 * array-like with item(), each File carrying webkitRelativePath "<root>/<path>". The game folder
 * is therefore indistinguishable from one the user selected, and no runtime change is needed.
 */
export function createHostedSource(files: DownloadedFile[]): RuntimeSource {
  const list: File[] = files.map(({ path, blob }) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const file = new File([blob], name, { type: 'application/octet-stream', lastModified: 0 });
    Object.defineProperty(file, 'webkitRelativePath', { value: `${HOSTED_ROOT_NAME}/${path}`, enumerable: true });
    return file;
  });
  const source: Record<number | symbol | string, unknown> = {
    length: list.length,
    item: (index: number): File | null => list[index] ?? null,
    [Symbol.iterator]: () => list[Symbol.iterator](),
  };
  list.forEach((file, index) => {
    source[index] = file;
  });
  return source as unknown as FileList;
}
