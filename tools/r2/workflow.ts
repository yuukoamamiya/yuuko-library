import { readFile, mkdir } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import path from 'node:path';
import { HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { r2Settings, type R2Settings } from './config.ts';
import { downloadOrigin, transferBook, TransferError, type ObjectStore } from './transfer.ts';
import type { Book } from '../../src/lib/books.ts';
import { requireCurrentPlan, planDir, type Plan } from '../book/plan.ts';
import type { UploadReport } from './report.ts';
import { writeFileAtomically } from '../atomic.ts';
import { withFileLock } from '../locks.ts';
import { errorCodeOf, httpStatusOf, ToolError } from '../errors.ts';

export function safeMessage(error: unknown): string {
  if (error instanceof TransferError) return error.message;
  const status = httpStatusOf(error);
  if (status === 401 || status === 403) return 'R2 认证失败或桶权限不足';
  if (status === 404) return 'R2 存储桶或对象不存在';
  if (error instanceof ToolError) return error.message;
  return 'R2 操作失败；请检查网络、权限和本地配置';
}
function failureRecord(error: unknown) {
  return { message: safeMessage(error), code: errorCodeOf(error, 'r2.unknown'), ...(httpStatusOf(error) === undefined ? {} : { httpStatus: httpStatusOf(error) }) };
}
async function connection(root: string) {
  try { loadEnvFile(path.join(root, '.env.local')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new TransferError('无法读取本机 .env.local');
  }
  const config = JSON.parse(await readFile(path.join(root, 'site.config.json'), 'utf8'));
  let settings: ReturnType<typeof r2Settings>;
  try { settings = r2Settings(config, process.env); } catch (error) { throw new TransferError((error as Error).message); }
  // maxAttempts covers signed S3 API calls only; public object GETs are verified by fetchWithRetry.
  const client = new S3Client({ region: 'auto', endpoint: settings.endpoint, credentials: settings.credentials,
    maxAttempts: 2, requestHandler: { connectionTimeout: 10000, requestTimeout: 120000 } });
  return { config, settings, client };
}
function objectStore(client: S3Client, bucket: string): ObjectStore {
  return {
    async head(key) {
      try {
        const value = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { bytes: value.ContentLength ?? -1, sha256: value.Metadata?.sha256 ?? '',
          contentType: value.ContentType ?? '', contentDisposition: value.ContentDisposition ?? '' };
      } catch (error) {
        if (httpStatusOf(error) === 404) return null;
        throw error;
      }
    },
    async put(key, bytes, headers) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, IfNoneMatch: '*',
        ContentType: headers.contentType, ContentDisposition: headers.contentDisposition,
        CacheControl: 'public, max-age=31536000, immutable', Metadata: { sha256: headers.sha256 } }));
    },
  };
}
async function loadPlan(root: string, id: string) {
  let plan; try { plan = await requireCurrentPlan(root, id); } catch { throw new TransferError('审核计划过期或内容被修改，请重新 prepare'); }
  const dir = planDir(root, id);
  if (!plan.books.length || plan.books.length > 200) throw new TransferError('计划内容无效');
  return { plan, dir };
}

/** Test/embedding seams; production callers pass only the first five arguments. */
export interface R2Hooks {
  config?: { downloadsUrl?: unknown };
  settings?: R2Settings;
  store?: ObjectStore;
  plan?: { plan: Plan; dir: string };
  reportDir?: string;
  fetcher?: typeof fetch;
  writeReport?: (reportPath: string, value: string) => Promise<void>;
}

export async function executeR2(root: string, command: string, planId?: string, bookId?: string,
  onProgress: (message: string) => void = () => {}, hooks: R2Hooks = {}) {
  if (!['check', 'upload', 'verify'].includes(command)) throw new TransferError('命令无效；运行 --help 查看帮助');
  const context = hooks.config && hooks.settings
    ? { config: hooks.config, settings: hooks.settings }
    : await connection(root);
  const client = 'client' in context && context.client instanceof S3Client ? context.client : undefined;
  try {
    if (command === 'check') {
      if (!client) throw new TransferError('R2 检查需要真实 S3 客户端');
      await client.send(new HeadBucketCommand({ Bucket: context.settings.bucket }));
      const result = await client.send(new ListObjectsV2Command({ Bucket: context.settings.bucket, MaxKeys: 1 }));
      return { status: 'connected', bucket: context.settings.bucket, endpoint: context.settings.endpoint,
        bucketReadable: true, listingReadable: true, sampleObjectCount: result.KeyCount ?? 0,
        writePermissionVerified: false, publicDownloadVerified: false, remoteWrites: false };
    }
    const resolvedPlan = hooks.plan ?? (planId ? await loadPlan(root, planId) : null);
    if (!resolvedPlan) throw new TransferError('上传或验证需要 --plan');
    const { plan, dir } = resolvedPlan;
    const origin = downloadOrigin(context.config.downloadsUrl);
    const books = bookId ? plan.books.filter(book => book.id === bookId) : [...plan.books];
    if (!books.length) throw new TransferError('计划中没有指定书籍');
    const pilot = books[0];
    const ordered = [pilot, ...books.filter(book => book.id !== pilot.id)];
    const store = hooks.store ?? objectStore(client!, context.settings.bucket);
    const reportDir = hooks.reportDir ?? path.join(root, '.local/uploads');
    await mkdir(reportDir, { recursive: true });
    const lockPath = path.join(reportDir, `${context.settings.bucket}.lock`);
    const reportPath = path.join(reportDir, `${plan.id}${bookId ? `-${bookId}` : ''}-${command}.json`);
    const report: UploadReport = {
      schemaVersion: 1, command: command as UploadReport['command'], planId: plan.id, reviewHash: plan.reviewHash,
      bucket: context.settings.bucket, origin,
      startedAt: new Date().toISOString(), finishedAt: null, status: 'running', expected: books.length, verified: [], failures: [] };
    let queue = Promise.resolve();
    let reportWriteFailed = false;
    function checkpoint() {
      const value = JSON.stringify(report, null, 2) + '\n';
      queue = queue.then(async () => {
        if (hooks.writeReport) await hooks.writeReport(reportPath, value);
        else await writeFileAtomically(reportPath, value);
      })
        .catch(error => {
          // Preserve transfer facts, but never report success when persistence failed.
          reportWriteFailed = true;
          report.failures.push({ id: 'report', ...failureRecord(error) });
          onProgress(`上传报告写入失败：${safeMessage(error)}`);
        });
      return queue;
    }
    async function run(book: Book) {
      try {
        const bytes = await readFile(path.join(dir, 'inputs', `${book.id}.epub`));
        const verified = await transferBook({ book, bytes, origin, store, readOnly: command === 'verify', fetcher: hooks.fetcher });
        report.verified.push(verified); await checkpoint();
        onProgress(`已校验 ${report.verified.length}/${books.length}：${book.title} (${verified.action})`);
        return true;
      } catch (error) {
        report.failures.push({ id: book.id, ...failureRecord(error) }); await checkpoint();
        onProgress(`校验失败：${book.title}；${safeMessage(error)}`);
        return false;
      }
    }
    return await withFileLock(lockPath, async () => {
      let thrown: unknown;
      try {
        await checkpoint();
        // The first object must pass a complete public GET before starting the batch.
        if (await run(ordered[0])) {
          const rest = ordered.slice(1);
          let cursor = 0;
          const concurrency = Math.min(3, rest.length);
          await Promise.all(Array.from({ length: concurrency }, async () => {
            while (cursor < rest.length) {
              const book = rest[cursor++];
              await run(book);
            }
          }));
        }
        report.status = report.failures.length || report.verified.length !== books.length ? 'failed' : 'verified';
        report.finishedAt = new Date().toISOString(); await checkpoint();
        if (reportWriteFailed) report.status = 'failed';
        return { status: report.status, planId: plan.id, bucket: context.settings.bucket, expected: books.length, verified: report.verified.length,
          uploaded: report.verified.filter(item => item.action === 'uploaded').length,
          reused: report.verified.filter(item => item.action === 'reused').length,
          failures: report.failures, report: reportPath, websiteDeployed: false };
      } catch (error) { thrown = error; throw error; }
      finally {
        try { await queue; }
        catch (error) { if (thrown === undefined) throw error; }
      }
    });
  } finally { client?.destroy(); }
}
