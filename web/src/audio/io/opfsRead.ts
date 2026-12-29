/**
 * Reads a cached blob without taking its lock, so that the IO worker, which owns the cache,
 * can keep playing from it.
 */
export async function readFromOpfsReadOnly(dir: string, hash: string): Promise<Uint8Array | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return null;
    const handle = await root.getDirectoryHandle(dir);
    const fh = await handle.getFileHandle(hash);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}
