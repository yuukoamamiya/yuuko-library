import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Book } from '../../src/lib/book.ts';
import { hashFile } from '../fs-inventory.ts';
import { sha256Hex } from '../hash.ts';

export const archiveVersionKey = (id: string, sourceSha256: string, archiveSha256: string, filename = '') =>
  `${id}@${sourceSha256}@${archiveSha256}${filename ? `@${sha256Hex(filename).slice(0, 12)}` : ''}`;

const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;

function appendCapped(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_OUTPUT_CHARS ? combined : combined.slice(-MAX_OUTPUT_CHARS);
}

/** Run a local binary with bounded output capture and explicit timeout termination. */
export function spawnCommand(
  exe: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      killEscalation = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* process already exited */ }
      }, 5000);
    }, options.timeoutMs);

    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = appendCapped(stdout, chunk); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = appendCapped(stderr, chunk); });
    child.once('error', error => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      const effectiveCode = timedOut ? 1 : (code ?? (signal ? 1 : 0));
      const timeoutNote = timedOut ? `\n[timeout after ${options.timeoutMs}ms]` : '';
      resolve({ code: effectiveCode, stdout, stderr: stderr + timeoutNote, timedOut });
    });
  });
}

export function isMetadataOnlyCatalogChange(
  current: Book,
  guard: { file: Book['file']; downloads: Book['downloads'] } | undefined,
  expectedSha256: string,
): boolean {
  return Boolean(
    guard
    && current.file.sha256 === expectedSha256
    && current.file.bytes === guard.file.bytes
    && current.file.filename === guard.file.filename
    && current.downloads.r2Key === guard.downloads.r2Key
    && current.downloads.r2Url === guard.downloads.r2Url,
  );
}

export async function stageVerifiedFile(
  sourceFile: string,
  stagingPath: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<void> {
  await mkdir(path.dirname(stagingPath), { recursive: true });
  try { await copyFile(sourceFile, stagingPath, fsConstants.COPYFILE_EXCL); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await chmod(stagingPath, 0o600);
  const info = await stat(stagingPath);
  if (info.size !== expectedBytes || await hashFile(stagingPath) !== expectedSha256) {
    throw new Error(`${label}校验失败`);
  }
}

export function findShareListRow(
  listing: string,
  shareId: string,
  remotePath: string,
  code: string,
): { row: string; url: string } | null {
  const row = listing.split(/\r?\n/u).find(line => {
    const tokens = line.trim().split(/\s+/u);
    return tokens.includes(shareId) && tokens.includes(code) && line.includes(remotePath);
  });
  const url = row?.match(/https:\/\/pan\.baidu\.com\/s\/[A-Za-z\d_-]+/u)?.[0];
  if (!row || !url || !/永久/iu.test(row)) return null;
  return { row, url };
}
