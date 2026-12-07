import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ToolError } from './errors.ts';

export interface FileLockOptions {
  /** Retained for API compatibility; live locks are never taken over based on age. */
  ttlMs?: number;
  now?: () => number;
  /** Warning sink; defaults to console.warn. */
  warn?: (message: string) => void;
  /** Retained for API compatibility; stale locks require manual inspection. */
  takeovers?: number;
}

type LockRecord = { pid: number; startedAt: string; token: string };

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
    return Number.isSafeInteger(value.pid) && typeof value.startedAt === 'string' && typeof value.token === 'string'
      ? { pid: value.pid!, startedAt: value.startedAt, token: value.token }
      : null;
  } catch { return null; }
}

const RETRYABLE_UNLINK_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

async function removeLockWithRetry(lockPath: string, warn: (message: string) => void): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(lockPath, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_UNLINK_ERRORS.has(code) || attempt >= 5) {
        warn(`无法移除锁文件 ${path.basename(lockPath)}：${(error as Error).message}`);
        return;
      }
      await pause(50 * 2 ** (attempt - 1));
    }
  }
}

/**
 * Cross-process mutex backed by an exclusively-created JSON lock file.
 * Unknown and stale locks are left in place for manual inspection. In
 * particular, age is not proof that a live process has stopped working.
 */
export async function withFileLock<T>(lockPath: string, options: FileLockOptions, run: () => Promise<T>): Promise<T>;
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T>;
export async function withFileLock<T>(lockPath: string, optionsOrRun: FileLockOptions | (() => Promise<T>), maybeRun?: () => Promise<T>): Promise<T> {
  const options = typeof optionsOrRun === 'function' ? {} : optionsOrRun;
  const run = typeof optionsOrRun === 'function' ? optionsOrRun : maybeRun!;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? console.warn;
  await mkdir(path.dirname(lockPath), { recursive: true });

  const token = randomUUID();
  const record: LockRecord = { pid: process.pid, startedAt: new Date(now()).toISOString(), token };
  let handle;
  let createdByUs = false;
  try {
    handle = await open(lockPath, 'wx', 0o600);
    createdByUs = true;
    // A competing reader may observe an empty or partial file here. Such a
    // record is treated as unknown/held, never as permission to unlink it.
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (createdByUs) {
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

    const existing = await readRecord(lockPath);
    const owner = existing ? `pid ${existing.pid}, startedAt ${existing.startedAt}` : '未知';
    if (!existing || processAlive(existing.pid)) {
      throw new ToolError(`${path.basename(lockPath)} 正在被更新（${owner}）`, { code: 'lock.held', retryable: true });
    }
    throw new ToolError(`${path.basename(lockPath)} 的锁记录显示进程已退出（${owner}）；请人工检查后清除`, { code: 'lock.stale' });
  }

  try { return await run(); }
  finally {
    await handle.close().catch(() => undefined);
    // Only the creator may remove its lock. If the path was replaced, leave
    // the replacement untouched. No automatic stale-lock takeover occurs.
    const current = await readRecord(lockPath);
    if (current?.token === token) await removeLockWithRetry(lockPath, warn);
  }
}
