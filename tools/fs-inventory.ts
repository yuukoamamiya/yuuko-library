import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from './errors.ts';

export interface HashTreeOptions {
  /** Basenames or relative paths to skip; paths always use forward slashes. */
  ignore?: string[] | ((relative: string) => boolean);
  /** Return an error message to reject a matching file (for example EPUB or credentials). */
  forbidden?: (relative: string) => string | null;
  /** Optional custom hash override for a file; return null to fall back to streaming SHA-256. */
  transformHash?: (relative: string, absolute: string) => Promise<string | null>;
}

const HASH_CONCURRENCY = 16;
const compareCodePoints = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('error', reject)
      .on('data', (chunk: Buffer) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Stream every file under `directory` and return posix-relative path -> SHA-256. */
export async function hashTree(directory: string, options: HashTreeOptions = {}): Promise<Record<string, string>> {
  const ignore = options.ignore;
  const skip = (relative: string, basename: string): boolean => typeof ignore === 'function'
    ? ignore(relative)
    : Boolean(ignore?.includes(basename) || ignore?.includes(relative));
  const files: { relative: string; absolute: string }[] = [];

  async function visit(relative: string) {
    const absolute = relative ? path.join(directory, ...relative.split('/')) : directory;
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new ToolError(`快照包含符号链接：${relative || '.'}`, { code: 'inventory.symlink' });
    if (info.isDirectory()) {
      for (const name of (await readdir(absolute)).sort(compareCodePoints)) {
        const child = relative ? `${relative}/${name}` : name;
        if (!skip(child, name)) await visit(child);
      }
      return;
    }
    if (!info.isFile()) throw new ToolError(`快照包含不支持的文件类型：${relative}`, { code: 'inventory.type' });
    const rejection = options.forbidden?.(relative);
    if (rejection) throw new ToolError(rejection, { code: 'inventory.forbidden' });
    files.push({ relative, absolute });
  }

  await visit('');
  const entries = new Array<[string, string]>(files.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(HASH_CONCURRENCY, files.length) }, async () => {
    while (cursor < files.length) {
      const index = cursor++;
      const { relative, absolute } = files[index];
      const hashed = options.transformHash ? await options.transformHash(relative, absolute) : null;
      entries[index] = [relative, hashed ?? await hashFile(absolute)];
    }
  }));
  entries.sort(([a], [b]) => compareCodePoints(a, b));
  return Object.fromEntries(entries);
}
