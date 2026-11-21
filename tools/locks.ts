import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from './errors.ts';

export interface FileLockOptions {
  /** A lock older than this is stale even when its PID still exists. */
  ttlMs?: number;
  now?: () => number;
  /** Warning sink; defaults to console.warn. */
  warn?: (message: string) => void;
  /** Maximum stale-lock takeovers before giving up. */
  takeovers?: number;
}

type LockRecord = { pid: number; startedAt: string };

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    // EPERM means the process exists but belongs to another account.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readRecord(lockPath: string): Promise<LockRecord | null> {
  try {
    const value = JSON.parse(await readFile(lockPath, 'utf8')) as Partial<LockRecord>;
    return typeof value.pid === 'number' && typeof value.startedAt === 'string' ? { pid: value.pid, startedAt: value.startedAt } : null;
  } catch { return null; }
}

/**
 * Cross-process mutex backed by an exclusively-created JSON lock file.
 * The lock records `{pid, startedAt}`; a held lock is taken over only when its
 * PID is gone or the file is older than the TTL.
 */
export async function withFileLock<T>(lockPath: string, options: FileLockOptions, run: () => Promise<T>): Promise<T>;
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T>;
export async function withFileLock<T>(lockPath: string, optionsOrRun: FileLockOptions | (() => Promise<T>), maybeRun?: () => Promise<T>): Promise<T> {
  const options = typeof optionsOrRun === 'function' ? {} : optionsOrRun;
  const run = typeof optionsOrRun === 'function' ? optionsOrRun : maybeRun!;
  const ttlMs = options.ttlMs ?? 30000;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? (message => console.warn(message));
  const maxTakeovers = options.takeovers ?? 3;
  await mkdir(path.dirname(lockPath), { recursive: true });

  let handle;
  for (let takeover = 0; ; takeover++) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() } satisfies LockRecord));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const record = await readRecord(lockPath);
      const age = now() - (await stat(lockPath)).mtimeMs;
      const stale = !record || !processAlive(record.pid) || age > ttlMs;
      if (!stale) {
        throw new ToolError(`${path.basename(lockPath)} 正在被更新（pid ${record?.pid ?? '未知'}, startedAt ${record?.startedAt ?? '未知'}）`,
          { code: 'lock.held', retryable: true });
      }
      if (takeover >= maxTakeovers) {
        throw new ToolError(`${path.basename(lockPath)} 的过期锁无法接管；请人工检查`, { code: 'lock.stale' });
      }
      warn(`接管过期锁 ${lockPath}（pid ${record?.pid ?? '未知'}, startedAt ${record?.startedAt ?? '未知'}）`);
      await rm(lockPath, { force: true });
    }
  }

  try { return await run(); }
  finally {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}
