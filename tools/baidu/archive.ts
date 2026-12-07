import { randomInt, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Book } from '../../src/lib/book.ts';
import { readBaidu, validateArchiveFields, validateBaiduDownload, writeBaidu, type BaiduDownload } from '../../src/lib/baidu.ts';
import { isCatalogCasConflict, readCatalogBook, writeCatalogBook } from '../catalog.ts';
import { replaceFileAtomically, writeFileAtomically } from '../atomic.ts';
import { hashFile } from '../fs-inventory.ts';
import { SHA256_HEX } from '../ids.ts';
import { withJournalLocks, persistSchema1Migration, saveJournalJson } from './journal.ts';
import { archiveVersionKey, findShareListRow, isMetadataOnlyCatalogChange, spawnCommand, stageVerifiedFile } from './shared.ts';
import { sha256Hex } from '../hash.ts';
import { call, confirmShareList, ensureRemoteDirectory, locateInputs, parseMeta, parseShare, probeRemoteFile,
  type Runner, BaiduError } from './transfer.ts';

export { archiveVersionKey } from './shared.ts';
export type ArchiveInfo = { filename: string; sha256: string; bytes: number; password: string };
export type ArchiveManifest = { bookId: string; sourceSha256: string; localArchive: string; archive: ArchiveInfo;
  headersEncrypted?: boolean; innerEpubSha256Verified?: boolean; remotePath?: string; fsId?: string;
  roundtripVerified?: boolean; publicPasswordVerified?: boolean; baidu?: BaiduDownload; publicCheckedAt?: string };
export type ArchiveJournalEntry = { id: string; sourceSha256: string; archiveSha256: string; archiveBytes?: number; remotePath: string;
  catalogHash: string; state: 'ready' | 'uploaded' | 'verified' | 'uncertain' | 'shared' | 'complete';
  catalogGuard?: { file: Book['file']; downloads: Book['downloads'] }; fsId?: string; shareId?: string; baidu?: BaiduDownload; error?: string };
export type ArchiveJournal = { schemaVersion: 1 | 2; updatedAt: string; entries: Record<string, ArchiveJournalEntry> };
export type RarRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const archiveNamePattern = /^[^\\/:*?"<>|\u0000-\u001f]+\.rar$/iu;
export const archiveDigest = sha256Hex;

/**
 * WinRAR has no password-file switch: -hp<password> is the only non-interactive
 * way to provide it, so the argument is visible to local process listings.
 * Archive passwords are public extraction codes (stored in the catalog), never
 * account credentials; keep them out of logs and never echo the argv.
 */
function rarPasswordSwitch(password: string): string { return `-hp${password}`; }

export function createRarRunner(exe: string): RarRunner {
  return async args => {
    const result = await spawnCommand(exe, args, { timeoutMs: 30 * 60 * 1000 });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  };
}

async function rarCall(run: RarRunner, args: string[], action: string) {
  const result = await run(args);
  if (result.code !== 0) throw new BaiduError(`WinRAR ${action} 未成功（退出码 ${result.code}）`);
  return result;
}
async function walkExtracted(dir: string): Promise<{ files: string[]; dirs: number; symlinks: number }> {
  const files: string[] = [];
  let dirs = 0;
  let symlinks = 0;
  for (const name of await readdir(dir)) {
    const entry = path.join(dir, name);
    const info = await lstat(entry);
    if (info.isSymbolicLink()) { symlinks++; continue; }
    if (info.isDirectory()) {
      dirs++;
      const sub = await walkExtracted(entry);
      files.push(...sub.files);
      dirs += sub.dirs;
      symlinks += sub.symlinks;
      continue;
    }
    if (info.isFile()) files.push(entry);
    else symlinks++;
  }
  return { files, dirs, symlinks };
}
async function verifyArchive(archivePath: string, archive: ArchiveInfo, sourceSha256: string,
  expectedEpubName: string, rarRun: RarRunner, scratchRoot = os.tmpdir()) {
  try { validateArchiveFields(archive); } catch (error) { throw new BaiduError((error as Error).message, { cause: error }); }
  const info = await stat(archivePath);
  if (info.size !== archive.bytes || await hashFile(archivePath) !== archive.sha256) throw new BaiduError('RAR 文件大小或 SHA-256 与 manifest 不符');
  const listing = await rarRun(['lb', '-p-', '-inul', archivePath]);
  if (listing.code !== 11) throw new BaiduError(`RAR 未证明文件头已加密（无密码 listing 退出码 ${listing.code}）`);
  const authListing = await rarRun(['lb', rarPasswordSwitch(archive.password), '-inul', archivePath]);
  if (authListing.code !== 0) throw new BaiduError(`WinRAR 内容列举未成功（退出码 ${authListing.code}）`);
  const listedEntries = authListing.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (listedEntries.length !== 1 || listedEntries[0] !== expectedEpubName || /[\\/\0]/u.test(listedEntries[0]) || listedEntries[0] === '..') {
    throw new BaiduError('RAR 必须只含正式文件名对应的一个 EPUB');
  }
  await rarCall(rarRun, ['t', rarPasswordSwitch(archive.password), '-inul', archivePath], '完整性测试');
  const extractRoot = await mkdtemp(path.join(scratchRoot, 'yuuko-rar-'));
  try {
    await rarCall(rarRun, ['x', rarPasswordSwitch(archive.password), '-inul', '-y', archivePath, `${extractRoot}${path.sep}`], '解包校验');
    const extracted = await walkExtracted(extractRoot);
    if (extracted.symlinks > 0 || extracted.dirs > 0 || extracted.files.length !== 1 || path.basename(extracted.files[0]) !== expectedEpubName) {
      throw new BaiduError('RAR 必须只含正式文件名对应的一个 EPUB');
    }
    const resolved = path.resolve(extracted.files[0]);
    if (!resolved.startsWith(path.resolve(extractRoot) + path.sep)) throw new BaiduError('RAR 解包路径超出临时目录');
    if (await hashFile(extracted.files[0]) !== sourceSha256) throw new BaiduError('RAR 内 EPUB SHA-256 与当前原版不符');
  } finally {
    const rootResolved = path.resolve(scratchRoot); const extractResolved = path.resolve(extractRoot);
    const relative = path.relative(rootResolved, extractResolved);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !path.basename(extractResolved).startsWith('yuuko-rar-')) throw new BaiduError('RAR 临时解包目录超出安全清理根目录，保留文件');
    await rm(extractResolved, { recursive: true, force: true });
  }
}
async function saveJson(file: string, value: unknown) {
  await writeFileAtomically(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}
export async function loadArchiveJournal(file: string): Promise<ArchiveJournal> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as ArchiveJournal;
    if (![1, 2].includes(value.schemaVersion) || !value.entries || typeof value.entries !== 'object') throw new Error();
    if (value.schemaVersion === 1) {
      const entries: Record<string, ArchiveJournalEntry> = {};
      for (const [id, entry] of Object.entries(value.entries)) entries[archiveVersionKey(id, entry.sourceSha256, entry.archiveSha256, entry.remotePath.split('/').at(-1))] = entry;
      return { ...value, entries };
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 2, updatedAt: new Date().toISOString(), entries: {} };
    throw new BaiduError('archive journal 格式无效');
  }
}
async function saveArchiveJournal(file: string, journal: ArchiveJournal) { await saveJournalJson(file, journal); }
async function persistArchiveJournalMigration(file: string, journal: ArchiveJournal) { return persistSchema1Migration(file, journal, saveArchiveJournal); }
import { withFileLock } from '../locks.ts';

function checkArchiveInput(name: string, password: string) {
  try {
    validateArchiveFields({ filename: name, sha256: '0'.repeat(64), bytes: 1, password });
  } catch (error) {
    throw new BaiduError((error as Error).message, { cause: error });
  }
}

export async function prepareArchive(root: string, book: Book, name: string, password: string,
  rarRun: RarRunner, options: { manifestPath?: string; scratchRoot?: string } = {}) {
  if (!archiveNamePattern.test(name) || path.basename(name) !== name || name.endsWith('. ') || name.endsWith('.')) throw new BaiduError('--name 必须是安全的 .rar 文件名');
  checkArchiveInput(name, password);
  const source = (await locateInputs(root, [book])).get(book.id)!;
  if (source.bytes !== book.file.bytes || await hashFile(source.file) !== book.file.sha256) throw new BaiduError(`${book.id}: 原 EPUB 校验失败`);
  const outputDir = path.join(root, '.local/baidu/archives', book.id, book.file.sha256);
  const archivePath = path.join(outputDir, name); await mkdir(outputDir, { recursive: true });
  if (path.basename(book.file.filename) !== book.file.filename || /[\\/\0]/u.test(book.file.filename)) throw new BaiduError('书目 EPUB 文件名无效');
  const inputPath = path.join(root, '.local/baidu/archive-inputs', book.id, book.file.sha256, book.file.filename);
  try { await stageVerifiedFile(source.file, inputPath, book.file.bytes, book.file.sha256, '归档输入 staging 文件'); }
  catch (error) { throw new BaiduError((error as Error).message, { cause: error }); }
  const lockPath = `${archivePath}.lock`;
  try {
    return await withFileLock(lockPath, {}, async () => {
      let cached: ArchiveInfo | null = null;
      try {
        const fileStat = await stat(archivePath);
        cached = { filename: name, sha256: await hashFile(archivePath), bytes: fileStat.size, password };
        await verifyArchive(archivePath, cached, book.file.sha256, book.file.filename, rarRun, options.scratchRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!cached) {
        const tempArchive = path.join(outputDir, `.build-${randomUUID()}.rar`);
        try {
          await rarCall(rarRun, ['a', '-ma5', '-ep', rarPasswordSwitch(password), '-inul', '-y', tempArchive, inputPath], '加密归档');
          const tempStat = await stat(tempArchive);
          const archive: ArchiveInfo = { filename: name, sha256: await hashFile(tempArchive), bytes: tempStat.size, password };
          await verifyArchive(tempArchive, archive, book.file.sha256, book.file.filename, rarRun, options.scratchRoot);
          await replaceFileAtomically(tempArchive, archivePath);
          cached = archive;
        } finally {
          // A failed build is retained for inspection; never remove a possibly useful artifact.
        }
      }
      const manifest: ArchiveManifest = { bookId: book.id, sourceSha256: book.file.sha256, localArchive: archivePath,
        archive: cached, headersEncrypted: true, innerEpubSha256Verified: true };
      const artifactNameKey = archiveDigest(name).slice(0, 12);
      const manifestPath = options.manifestPath ?? path.join(root, '.local/baidu/archive-manifests', `${book.id}-${book.file.sha256}-${artifactNameKey}.json`);
      await saveJson(manifestPath, manifest);
      return { manifestPath, manifest };
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'lock.held') throw new BaiduError('此 RAR 正在生成；检查锁状态后重试', { code: 'baidu.locked', retryable: true });
    throw error;
  }
}

function archiveRemotePath(id: string, sourceSha: string, archive: ArchiveInfo) {
  return `/yuuko-library/archives/${id}/${sourceSha}/${archive.sha256}/${archive.filename}`;
}
function validateManifest(value: ArchiveManifest, book: Book) {
  try { validateArchiveFields(value.archive); }
  catch (error) { throw new BaiduError((error as Error).message, { cause: error }); }
  if (value.bookId !== book.id || value.sourceSha256 !== book.file.sha256 || !SHA256_HEX.test(value.sourceSha256)) {
    throw new BaiduError('archive manifest 与当前书目版本不匹配');
  }
  const remote = archiveRemotePath(book.id, book.file.sha256, value.archive);
  if (value.remotePath && value.remotePath !== remote) throw new BaiduError('archive manifest 远端路径与固定路径不符');
  if (value.baidu) {
    validateBaiduDownload(value.baidu, book.file.sha256);
    if (!value.baidu.archive || value.baidu.archive.filename !== value.archive.filename || value.baidu.archive.sha256 !== value.archive.sha256
      || value.baidu.archive.bytes !== value.archive.bytes || value.baidu.archive.password !== value.archive.password || value.baidu.path !== remote
      || (value.fsId && value.fsId !== value.baidu.fsId)) throw new BaiduError('archive manifest 分享记录与 RAR 元数据不符');
  }
  return remote;
}

export async function publishArchive(root: string, books: Book[], manifestPath: string, run: Runner, rarRun: RarRunner,
  options: { journalPath?: string; roundtripRoot?: string; now?: () => Date } = {}) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ArchiveManifest;
  const book = books.find(item => item.id === manifest.bookId);
  if (!book) throw new BaiduError(`archive manifest 指向未知书目：${manifest.bookId}`);
  const remotePath = validateManifest(manifest, book);
  const initialCatalog = await readCatalogBook(root, book.id); if (!initialCatalog) throw new BaiduError('catalog 书目不存在');
  const current = initialCatalog.book; const beforeHash = initialCatalog.hash;
  if (current.file.sha256 !== manifest.sourceSha256 || current.file.bytes !== book.file.bytes) throw new BaiduError('catalog 原 EPUB 已变化');
  const journalFile = options.journalPath ?? path.join(root, '.local/baidu/archive-journal.json');
  return await withJournalLocks(root, journalFile, 'archive', async () => {
    const journal = await loadArchiveJournal(journalFile); await persistArchiveJournalMigration(journalFile, journal);
    const key = archiveVersionKey(book.id, book.file.sha256, manifest.archive.sha256, manifest.archive.filename);
    const previous = journal.entries[key];
    if (Object.values(journal.entries).some(entry => entry.id === book.id && entry.state === 'uncertain'
      && (entry !== previous || !entry.baidu))) {
      throw new BaiduError(`${book.id}: 有未解决的 RAR 未知分享结果；必须先诊断恢复，不能切换归档版本`);
    }
    const rawFile = path.join(root, '.local/baidu/journal.json');
    try {
      const raw = JSON.parse(await readFile(rawFile, 'utf8')) as { entries?: Record<string, { id?: string; state?: string }> };
      if (Object.values(raw.entries ?? {}).some(entry => entry.id === book.id && entry.state === 'uncertain')) {
        throw new BaiduError(`${book.id}: 有未解决的原 EPUB 分享结果；必须先诊断恢复，不能切换到 RAR 发布`);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const reusedVerifiedRecord = Boolean(previous?.state === 'complete' && previous.baidu);
    if (!reusedVerifiedRecord) {
      await verifyArchive(manifest.localArchive, manifest.archive, book.file.sha256, book.file.filename, rarRun);
    }
    if (reusedVerifiedRecord && previous?.baidu) {
      if (JSON.stringify(readBaidu(current)) !== JSON.stringify(previous.baidu)) throw new BaiduError('已验证 RAR 分享字段已变化，拒绝覆盖');
      if (beforeHash !== previous.catalogHash) {
        if (!isMetadataOnlyCatalogChange(current, previous.catalogGuard, previous.sourceSha256)) {
          throw new BaiduError('文件或下载字段已变化，拒绝刷新 RAR fingerprint');
        }
        previous.catalogHash = beforeHash; previous.catalogGuard = { file: current.file, downloads: current.downloads };
        journal.entries[key] = previous; await saveArchiveJournal(journalFile, journal);
      } else if (!previous.catalogGuard && JSON.stringify(readBaidu(current)) === JSON.stringify(previous.baidu)) {
        previous.catalogGuard = { file: current.file, downloads: current.downloads };
        journal.entries[key] = previous; await saveArchiveJournal(journalFile, journal);
      }
    }
    let record: ArchiveJournalEntry = previous ?? { id: book.id, sourceSha256: book.file.sha256,
      archiveSha256: manifest.archive.sha256, archiveBytes: manifest.archive.bytes, remotePath, catalogHash: beforeHash,
      catalogGuard: { file: current.file, downloads: current.downloads }, state: 'ready' };
    if (record.remotePath !== remotePath) throw new BaiduError('archive journal 远端路径与本次归档不符');
    if (manifest.baidu) { record.baidu = manifest.baidu; record.fsId = manifest.baidu.fsId; record.state = 'shared'; }
    else if (record.baidu && record.state === 'uncertain') {
      // A known share is only looked up again; share set is never repeated.
    }
    const remote = await probeRemoteFile(run, remotePath);
    if (!remote && record.state !== 'ready') throw new BaiduError('归档 journal 声称远端对象已存在，但 meta 查无此文件');
    if (!remote && record.state === 'ready') {
      await ensureRemoteDirectory(run, path.posix.dirname(remotePath));
      const localStat = await stat(manifest.localArchive);
      if (localStat.size !== manifest.archive.bytes || await hashFile(manifest.localArchive) !== manifest.archive.sha256) throw new BaiduError('上传前 RAR 本地哈希已变化');
      await call(run, ['upload', '--policy', 'skip', '--retry', '0', '-p', '1', manifest.localArchive, path.posix.dirname(remotePath)],
        out => /上传文件成功|上传成功|成功上传|跳过|upload(?:ed)? successfully/iu.test(out));
      const uploaded = await probeRemoteFile(run, remotePath);
      if (!uploaded || uploaded.bytes !== manifest.archive.bytes) throw new BaiduError('RAR 上传后 meta 核对失败');
      record.fsId = uploaded.fsId; record.state = 'uploaded'; journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
    } else if (remote) {
      if (remote.bytes !== manifest.archive.bytes || (record.fsId && remote.fsId !== record.fsId)) throw new BaiduError('远端 RAR meta 与 manifest 不匹配');
      record.fsId = remote.fsId;
      if (record.state === 'ready') { record.state = 'uploaded'; journal.entries[key] = record; await saveArchiveJournal(journalFile, journal); }
    }
    const meta = parseMeta(await call(run, ['meta', remotePath]), remotePath);
    if (meta.bytes !== manifest.archive.bytes || (record.fsId && meta.fsId !== record.fsId)) throw new BaiduError('远端 RAR meta 核验失败');
    record.fsId = meta.fsId;
    const roundtripBase = path.join(options.roundtripRoot ?? path.join(root, '.local/baidu/archive-roundtrip'), `${book.id}-${manifest.archive.sha256}`);
    const roundtripCache = path.join(roundtripBase, manifest.archive.filename);
    const cacheMatches = async (file: string) => {
      try {
        const fileStat = await stat(file);
        return fileStat.isFile() && fileStat.size === manifest.archive.bytes && await hashFile(file) === manifest.archive.sha256;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    };
    if (!(await cacheMatches(roundtripCache))) {
      const attemptDir = path.join(roundtripBase, `attempt-${randomUUID()}`);
      const attemptFile = path.join(attemptDir, manifest.archive.filename);
      try {
        await mkdir(attemptDir, { recursive: true });
        await call(run, ['download', '--saveto', attemptDir, '--mode', 'pcs', '--retry', '0', '-p', '1', remotePath],
          out => /下载完成|下载成功|成功下载|download(?:ed)? successfully/iu.test(out));
        if (!(await cacheMatches(attemptFile))) throw new BaiduError('远端 RAR 完整回读 SHA-256 失败');
        await replaceFileAtomically(attemptFile, roundtripCache);
      } finally {
        await rm(attemptDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await verifyArchive(roundtripCache, manifest.archive, book.file.sha256, book.file.filename, rarRun);
    if (!['uncertain', 'shared', 'complete'].includes(record.state)) record.state = 'verified';
    journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
    if (manifest.baidu) {
      validateBaiduDownload(manifest.baidu, book.file.sha256);
      const listed = await call(run, ['share', 'list']); confirmShareList(listed, manifest.baidu);
      if (listed.includes(manifest.baidu.shareId) && meta.fsId === manifest.baidu.fsId) record.baidu = manifest.baidu;
      else throw new BaiduError('现有RAR分享无法远端复核');
      record.state = 'shared';
    } else if (record.state === 'complete' || record.state === 'shared') {
      if (!record.baidu) throw new BaiduError('完成的归档journal缺少分享记录');
      const listed = await call(run, ['share', 'list']); confirmShareList(listed, record.baidu);
    } else if (record.state === 'uncertain') {
      if (!record.baidu) throw new BaiduError('分享结果未知且 journal 无可核对分享记录，禁止重复创建');
      const listed = await call(run, ['share', 'list']); confirmShareList(listed, record.baidu); record.state = 'shared';
    } else if (record.state === 'verified') {
      const password = Array.from({ length: 4 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('');
      record.state = 'uncertain'; journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
      const out = await call(run, ['share', 'set', '-p', password, '--period', '0', remotePath]); const share = parseShare(out);
      if (share.code !== password) throw new BaiduError('RAR 分享提取码与请求不符，分享状态未知');
      record.shareId = share.shareId;
      record.baidu = { url: share.url, code: share.code, fileSha256: book.file.sha256, fsId: meta.fsId, shareId: share.shareId,
        path: remotePath, expiresAt: null, verifiedAt: (options.now?.() ?? new Date()).toISOString(), archive: manifest.archive };
      validateBaiduDownload(record.baidu, book.file.sha256); journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
      const listed = await call(run, ['share', 'list']); confirmShareList(listed, record.baidu); record.state = 'shared';
    }
    if (!record.baidu) throw new BaiduError('归档分享未确认，状态暂停');
    writeBaidu(current, record.baidu);
    record.catalogHash = await writeCatalogBook(root, current, beforeHash).catch(error => {
      if (isCatalogCasConflict(error)) throw new BaiduError('RAR 发布期间 catalog 发生竞态变化', { cause: error });
      throw error;
    });
    record.catalogGuard = { file: current.file, downloads: current.downloads };
    record.state = 'complete'; journal.entries[key] = record;
    await saveArchiveJournal(journalFile, journal);
    return { id: book.id, status: 'complete', reused: Boolean(manifest.baidu || reusedVerifiedRecord), remotePath };
  });
}

export async function recoverUnknownArchiveShare(root: string, books: Book[], manifestPath: string, run: Runner,
  shareId: string, code: string, options: { journalPath?: string; roundtripRoot?: string; now?: () => Date; rarRun?: RarRunner } = {}) {
  if (!/^\d+$/u.test(shareId) || !/^[a-z\d]{4}$/iu.test(code)) throw new BaiduError('RAR 恢复需要精确 share ID 和 4 位提取码');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ArchiveManifest;
  const book = books.find(item => item.id === manifest.bookId);
  if (!book) throw new BaiduError('RAR manifest 不足以恢复未知分享');
  const remotePath = validateManifest(manifest, book);
  const journalFile = options.journalPath ?? path.join(root, '.local/baidu/archive-journal.json');
  return await withJournalLocks(root, journalFile, 'archive', async () => {
    const journal = await loadArchiveJournal(journalFile); await persistArchiveJournalMigration(journalFile, journal);
    const key = archiveVersionKey(book.id, manifest.sourceSha256, manifest.archive.sha256, manifest.archive.filename);
    const record = journal.entries[key];
    if (!record || record.state !== 'uncertain' || record.remotePath !== remotePath) throw new BaiduError('RAR manifest 未对应未知分享记录');
    const meta = parseMeta(await call(run, ['meta', remotePath]), remotePath);
    if (meta.bytes !== manifest.archive.bytes || (record.fsId && record.fsId !== meta.fsId)) throw new BaiduError('远端 RAR meta 与 manifest 不匹配');
    const roundtripDir = path.join(options.roundtripRoot ?? path.join(root, '.local/baidu/archive-recovery'), `${book.id}-${manifest.archive.sha256}-${randomUUID()}`);
    await mkdir(roundtripDir, { recursive: true });
    await call(run, ['download', '--saveto', roundtripDir, '--mode', 'pcs', '--retry', '0', '-p', '1', remotePath],
      out => /下载完成|下载成功|成功下载|download(?:ed)? successfully/iu.test(out));
    const downloadedPath = path.join(roundtripDir, manifest.archive.filename);
    const downloadedStat = await stat(downloadedPath);
    if (downloadedStat.size !== manifest.archive.bytes || await hashFile(downloadedPath) !== manifest.archive.sha256) throw new BaiduError('远端 RAR 完整 SHA-256 不匹配');
    if (options.rarRun) {
      await verifyArchive(downloadedPath, manifest.archive, manifest.sourceSha256, book.file.filename, options.rarRun);
    }
    const listing = await call(run, ['share', 'list']);
    const matched = findShareListRow(listing, shareId, remotePath, code);
    if (!matched) throw new BaiduError('share list 未确认指定 RAR 分享、路径、提取码与永久期限');
    const { url } = matched;
    if (record.baidu && (record.baidu.shareId !== shareId || record.baidu.code !== code || record.baidu.url !== url)) throw new BaiduError('恢复分享与 journal 已知记录不匹配');
    const baidu: BaiduDownload = { url, code, fileSha256: manifest.sourceSha256, fsId: meta.fsId, shareId, path: remotePath,
      expiresAt: null, verifiedAt: (options.now?.() ?? new Date()).toISOString(), archive: manifest.archive };
    validateBaiduDownload(baidu, manifest.sourceSha256); confirmShareList(listing, baidu);
    record.fsId = meta.fsId; record.baidu = baidu; record.state = 'shared'; journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
    const loaded = await readCatalogBook(root, book.id); if (!loaded) throw new BaiduError('RAR 恢复书目不存在');
    const current = loaded.book; const originalHash = loaded.hash;
    if (current.file.sha256 === manifest.sourceSha256) {
      if (readBaidu(current) && JSON.stringify(readBaidu(current)) !== JSON.stringify(baidu)) throw new BaiduError('当前版本已有另一百度分享；历史恢复 checkpoint 已保留，拒绝覆盖');
      writeBaidu(current, baidu);
      record.catalogHash = await writeCatalogBook(root, current, originalHash).catch(error => { if (isCatalogCasConflict(error)) throw new BaiduError('RAR 恢复期间 catalog 发生竞态变化', { cause: error }); throw error; }); record.catalogGuard = { file: current.file, downloads: current.downloads };
      record.state = 'complete'; journal.entries[key] = record; await saveArchiveJournal(journalFile, journal);
      return { status: 'recovered', id: book.id, sourceSha256: manifest.sourceSha256, archiveSha256: manifest.archive.sha256 };
    }
    return { status: 'historical-share-resolved', id: book.id, sourceSha256: manifest.sourceSha256, archiveSha256: manifest.archive.sha256 };
  });
}
