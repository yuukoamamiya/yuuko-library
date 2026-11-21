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
}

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
  const result: Record<string, string> = {};
  const ignore = options.ignore;
  const skip = (relative: string, basename: string): boolean => typeof ignore === 'function'
    ? ignore(relative)
    : Boolean(ignore?.includes(basename) || ignore?.includes(relative));

  async function visit(relative: string) {
    const absolute = relative ? path.join(directory, ...relative.split('/')) : directory;
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new ToolError(`快照包含符号链接：${relative || '.'}`, { code: 'inventory.symlink' });
    if (info.isDirectory()) {
      for (const name of (await readdir(absolute)).sort((a, b) => a.localeCompare(b, 'en'))) {
        const child = relative ? `${relative}/${name}` : name;
        if (!skip(child, name)) await visit(child);
      }
      return;
    }
    if (!info.isFile()) throw new ToolError(`快照包含不支持的文件类型：${relative}`, { code: 'inventory.type' });
    const rejection = options.forbidden?.(relative);
    if (rejection) throw new ToolError(rejection, { code: 'inventory.forbidden' });
    result[relative] = await hashFile(absolute);
  }

  await visit('');
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'en')));
}
