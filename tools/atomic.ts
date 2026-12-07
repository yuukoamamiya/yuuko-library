import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
export type RenameOperation = (source: string, target: string) => Promise<void>;
export type PauseOperation = (milliseconds: number) => Promise<void>;
export type RandomOperation = () => number;
const pause: PauseOperation = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

/** Retry only transient local rename failures; leave both paths intact on exhaustion. */
export async function replaceFileAtomically(source: string, target: string, renameFile: RenameOperation = rename,
  wait: PauseOperation = pause, attempts = 10, delayMs = 150, random: RandomOperation = Math.random): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await renameFile(source, target); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_ERRORS.has(code) || attempt >= attempts) throw error;
      // Exponential backoff with jitter: 150, 300, 600... plus 0–50 ms.
      await wait(delayMs * 2 ** (attempt - 1) + Math.floor(random() * 51));
    }
  }
}

/** Write a file via a sibling temporary file and atomic rename with Windows lock retries. */
export async function writeFileAtomically(target: string, content: string | Uint8Array,
  options: { mode?: number } = {}): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx', ...(options.mode === undefined ? {} : { mode: options.mode }) });
    await replaceFileAtomically(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
