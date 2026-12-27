import { readFile, writeFile, readdir, mkdir, copyFile, cp, lstat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { extractEpub } from './epub.ts';
import { sha256Hex } from '../hash.ts';
import { isBookId, MAX_BOOK_ID } from '../ids.ts';
import { assertHttpsOrigin } from '../site-config.ts';
import { buildSite } from '../astro-build.ts';
import type { Book } from '../../src/lib/books.ts';
import { validateCategories, categoryLabel } from '../../src/lib/categories.ts';
import { type Input, type Plan, SOURCE_PATHS, planDir, exists, sourceFingerprint, inspectPlan, inventory } from './plan.ts';
import { CliError } from './errors.ts';
import { assertBookId, isIsbn13, readNoIsbnIds } from './id.ts';
import { readCatalogBook } from '../catalog.ts';
const jsonRead = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
async function jsonWrite(file: string, data: unknown) { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8'); }
function checkInput(input: Input) {
  if (!input || typeof input !== 'object' || typeof input.id !== 'string' || typeof input.epub !== 'string'
    || (input.model !== undefined && typeof input.model !== 'string')
    || (input.change !== undefined && typeof input.change?.note !== 'string')
    || (input.update !== undefined && typeof input.update !== 'boolean')) {
    throw new CliError('manifest 条目字段类型无效');
  }
  if (!isBookId(input.id)) {
    throw new CliError(`id 必须为有效 ISBN-13 或不超过 ${MAX_BOOK_ID} 字符的小写英文、数字及连字符 slug`);
  }
  if (!input.epub || !input.epub.toLowerCase().endsWith('.epub')) {
    throw new CliError(`${input.id} 需要本地 EPUB 路径`);
  }
  if (input.kind && !['ai-translation', 'transcription'].includes(input.kind)) {
    throw new CliError('无效的版本类型');
  }
  if (input.kind === 'transcription' && input.proofreader != null) throw new CliError('中文出版物转录不得填写校对模型');
  if (input.kind === 'transcription' ? input.model !== undefined : !input.model?.trim()) {
    throw new CliError('AI 译本必须填写 model；中文出版物转录不得填写 model');
  }
  if (!input.update && (!Array.isArray(input.categories) || input.categories.length === 0)) {
    throw new CliError('新增必须指定 --category');
  }
  if (!input.update || input.categories !== undefined) {
    try { validateCategories(input.categories); }
    catch (error) { throw new CliError((error as Error).message); }
  }
}
function prepareEdition(input: Input, previous?: Book['edition']): Book['edition'] {
  if (input.kind === 'transcription') return { kind: 'transcription', model: null };
  const model = input.model!.trim();
  let proofreader = input.proofreader;
  if (proofreader === undefined && previous?.kind === 'ai-translation'
    && previous.model.trim().toLowerCase() === model.toLowerCase()) {
    proofreader = previous.proofreader;
  }
  return { kind: 'ai-translation', model, ...(proofreader != null && { proofreader }) };
}
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export function prepareChangelog(previous: Pick<Book, 'publishedAt' | 'changelog'> | null, change: Input['change'], today: string) {
  if (change === undefined) return previous?.changelog;
  const date = change.date ?? today;
  const entries = previous?.changelog ?? [];
  if (entries.some(entry => entry.date === date && entry.note === change.note)) return entries;
  const result = [...entries];
  if (!entries.length && previous?.publishedAt) {
    const published = shanghaiDate.format(new Date(previous.publishedAt));
    if (published < date) result.push({ date: published, note: '首次上架。' });
  }
  result.push({ date, note: change.note });
  return result;
}
function buildCheckedSite(root: string, dir: string) {
  const site = path.join(dir, 'site');
  try { buildSite(site, root); }
  catch (error) { throw new CliError((error as Error).message, 4); }
}
export async function prepareBooks(root:string,inputs:Input[],onProgress:(message:string)=>void=message=>process.stderr.write(message+'\n')): Promise<Plan> {

  if (!inputs.length || inputs.length > 200) throw new CliError('每批应包含 1–200 本书');
  inputs.forEach(checkInput);
  const noIsbnIds = await readNoIsbnIds(root);
  for (const input of inputs) {
    try { assertBookId(input.id, noIsbnIds); }
    catch (error) { throw new CliError((error as Error).message); }
  }
  if (new Set(inputs.map(input => input.id)).size !== inputs.length) throw new CliError('本批包含重复 id');
  const id = `p-${randomUUID()}`;
  const dir = planDir(root, id);
  const baseFingerprint = await sourceFingerprint(root);
  const config = await jsonRead(path.join(root, 'site.config.json'));
  const downloadsOrigin = config.downloadsUrl ? assertHttpsOrigin(config.downloadsUrl, 'downloadsUrl').origin : null;
  const changes: Plan['changes'] = []; const books: Book[] = [];
  const today = shanghaiDate.format(new Date());
  const previousBooks = new Map<string, Book>();
  for (const input of inputs) {
    const existing = await readCatalogBook(root, input.id);
    if (Boolean(existing) !== Boolean(input.update)) throw new CliError(existing
      ? `${input.id} 已存在；更新需要 --update` : `${input.id} 不存在，不能更新`, 3);
    if (existing) previousBooks.set(input.id, existing.book);
  }
  await mkdir(path.join(dir, 'inputs'), { recursive: true });
  try {
    const site = path.join(dir, 'site');
    for (const relative of SOURCE_PATHS.filter(name => name !== 'tools')) {
      const source = path.join(root, relative);
      if (await exists(source)) await cp(source, path.join(site, relative), { recursive: true });
    }
    for (const input of inputs) {
      const resolvedInput = path.resolve(input.epub);
      const sourceStat = await lstat(resolvedInput);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new CliError(`${input.id}: EPUB 必须是普通文件`);
      if (sourceStat.size > 256 * 1024 * 1024) throw new CliError(`${input.id}: EPUB 超过 256 MB 上限`);
      const frozen = path.join(dir, 'inputs', `${input.id}.epub`);
      await copyFile(resolvedInput, frozen);
      const metadata = await extractEpub(frozen);
      let cover: string | null = null;
      if (metadata.cover) {
        cover = `/covers/${input.id}/${sha256Hex(metadata.cover.bytes)}.${metadata.cover.extension}`;
        const destination = path.join(site, 'public', cover.slice(1));
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, metadata.cover.bytes);
      }
      const previous = previousBooks.get(input.id) ?? null;
      const categories = input.categories ?? previous?.categories;
      if (!categories?.length) throw new CliError('新增必须指定 --category');
      const r2Key = `books/${input.id}/${metadata.sha256}.epub`;
      const sameFile = Boolean(previous && previous.file.sha256 === metadata.sha256 && previous.file.bytes === metadata.bytes);
      const changelog = prepareChangelog(previous, input.change, today);
      const book: Book = { schemaVersion: 1, id: input.id,
        title: metadata.title, authors: metadata.authors, description: metadata.description, subjects: metadata.subjects,
        categories,
        cover, edition: prepareEdition(input, previous?.edition),
        ...(changelog && { changelog }),
        file: { sha256: metadata.sha256, bytes: metadata.bytes,
          filename: previous?.file.sha256 === metadata.sha256 && previous.file.bytes === metadata.bytes
            ? previous.file.filename : path.basename(input.epub) },
        downloads: { r2Key, r2Url: downloadsOrigin ? `${downloadsOrigin}/${r2Key}` : null,
          mirrors: sameFile ? previous!.downloads.mirrors : {} },
        publishedAt: previous?.publishedAt ?? null, updatedAt: previous?.updatedAt ?? null };
      const warnings = [...metadata.warnings];
      if (isIsbn13(input.id)) {
        if (!metadata.isbns.length) warnings.push('EPUB metadata 未包含 ISBN，请核对 ID 来源');
        else if (!metadata.isbns.includes(input.id)) warnings.push(`EPUB metadata ISBN 与 ID 不一致：${metadata.isbns.join('、')}`);
      }
      if (previous && Object.keys(previous.downloads.mirrors).length > 0 && !sameFile) warnings.push('新文件不沿用原网盘分享链接');
      if (previous && !sameFile && !input.change) warnings.push('EPUB 已更换，未填写修订说明。若有内容修订，可在 manifest 的 change.note 中说明。');
      changes.push({ id: book.id, operation: input.update ? 'update' : 'add', warnings });
      books.push(book);
      await jsonWrite(path.join(site, 'catalog/books', `${input.id}.json`), book);
      onProgress(`已准备 ${books.length}/${inputs.length}：${book.title}`);
    }
    if (await sourceFingerprint(root) !== baseFingerprint) throw new CliError('准备期间工作区发生变化，请重新准备', 3);
    await jsonWrite(path.join(site, 'catalog/preview.json'), { planId: id, bookIds: books.map(book => book.id) });
    buildCheckedSite(root, dir);
    const files = await inventory(dir, ['inputs', 'site']);
    const plan: Plan = { schemaVersion: 1, id, status: 'prepared', createdAt: new Date().toISOString(),
      baseFingerprint, reviewHash: '', inventory: files, books, changes };
    plan.reviewHash = sha256Hex(JSON.stringify({ baseFingerprint, inventory: files, books, changes }));
    await jsonWrite(path.join(dir, 'plan.json'), plan);
    await writeFile(path.join(dir, 'report.md'), [
      `# 本地上架预览 ${id}`, '', `审核摘要：${plan.reviewHash}`, '',
      '尚未上传、创建分享或部署。请先预览并确认具体内容。', '',
      ...books.flatMap((book, index) => [`## ${book.title}`, `- ID：${book.id}`, `- 作者：${book.authors.join(' / ')}`,
        `- 版本：${book.edition.kind === 'transcription' ? '中文出版物转录' : book.edition.model}`,
        ...(book.edition.kind === 'ai-translation' && book.edition.proofreader ? [`- 校对模型：${book.edition.proofreader}`] : []),
        ...(inputs[index].change ? [`- 修订说明：${inputs[index].change.date ?? today} ${inputs[index].change.note}`] : []),
        `- 分类：${book.categories.map(categoryLabel).join('、')}`, `- 标签：${book.subjects.join('、') || '无'}`, `- 文件：${book.file.bytes} bytes / ${book.file.sha256}`,
        `- 警告：${changes.find(change => change.id === book.id)!.warnings.join('；') || '无'}`, '']),
    ].join('\n'), 'utf8');
    return plan;
  } catch (error) {
    await jsonWrite(path.join(dir, 'failure.json'), { status: 'failed', error: (error as Error).message }).catch(() => undefined);
    throw error;
  }
}
export async function validatePlan(root:string,plan:Plan) {
  const errors = await inspectPlan(root,plan);
  if (errors.length) throw new CliError(errors.join('；'), 3);
  const dir = planDir(root,plan.id); const site = path.join(dir, 'site');
  for (const book of plan.books) {
    const metadata = await extractEpub(path.join(dir, 'inputs', `${book.id}.epub`));
    if (metadata.sha256 !== book.file.sha256 || metadata.title !== book.title) throw new CliError(`${book.id} 输入与记录不一致`, 4);
    if (book.downloads.r2Url && !book.downloads.r2Url.startsWith('https://')) throw new CliError('下载 URL 必须使用 HTTPS', 4);
    const record = await jsonRead(path.join(site, 'catalog/books', `${book.id}.json`));
    if (JSON.stringify(record) !== JSON.stringify(book)) throw new CliError('书目与计划记录不一致', 4);
  }
  buildCheckedSite(root, dir);
  const dist = path.join(site, 'dist');
  const index: { id: string }[] = await jsonRead(path.join(dist, 'search-index.json'));
  for (const book of plan.books) {
    if (!index.some(entry => entry.id === book.id) || !await exists(path.join(dist, 'books', book.id, 'index.html'))) {
      throw new CliError(`${book.id} 缺少页面或索引`, 4);
    }
  }
  const resolvedDist = path.resolve(dist);
  async function checkArtifactTarget(rawUrl: string): Promise<void> {
    if (rawUrl.startsWith('//')) return;
    let target: string;
    try { target = decodeURIComponent(rawUrl); }
    catch { throw new CliError(`内部链接编码无效：${rawUrl}`, 4); }
    if (/[\\\0]/u.test(target)) throw new CliError(`内部链接路径无效：${rawUrl}`, 4);
    const relative = target.endsWith('/') ? `${target}index.html` : target;
    const resolved = path.resolve(resolvedDist, `.${relative}`);
    const rel = path.relative(resolvedDist, resolved);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || !(await exists(resolved))) {
      throw new CliError(`失效的内部链接：${target}`, 4);
    }
  }
  async function checkArtifacts(folder: string): Promise<void> {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) await checkArtifacts(file);
      else if (/\.epub$/iu.test(item.name)) throw new CliError('构建产物不应包含 EPUB', 4);
      else if (/\.html$/u.test(item.name)) {
        const html = await readFile(file, 'utf8');
        for (const match of html.matchAll(/(?:href|src)="(\/[^"?#]*)(?:[?#][^"]*)?"/gu)) {
          await checkArtifactTarget(match[1]);
        }
        for (const srcsetMatch of html.matchAll(/\bsrcset="([^"]*)"/gu)) {
          for (const candidate of srcsetMatch[1].split(',')) {
            const urlPart = candidate.trim().split(/\s+/u)[0];
            if (!urlPart || !urlPart.startsWith('/')) continue;
            await checkArtifactTarget(urlPart.split(/[?#]/u)[0]);
          }
        }
      }
    }
  }
  await checkArtifacts(dist);
  const afterBuild = await inspectPlan(root,plan);
  if (afterBuild.length) throw new CliError(`重新构建与审核内容不一致：${afterBuild.join('；')}`, 3);
  return { valid: true, books: plan.books.length, reviewHash: plan.reviewHash };
}
export async function servePreview(root:string,plan:Plan,port:number,
  options: { distRoot?: string; onReady?: (server: import('node:http').Server) => void } = {}) {
  if (!options.distRoot) {
    const errors = await inspectPlan(root,plan);
    if (errors.length) throw new CliError(errors.join('；'), 3);
  }
  const distRoot = path.resolve(options.distRoot ?? path.join(planDir(root,plan.id), 'site/dist'));
  if (!(await exists(path.join(distRoot, 'index.html')))) throw new CliError('预览构建不存在，请运行 validate', 4);
  const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
    '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405).end(); return; }
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
      if (/[\\\0]/u.test(pathname)) { response.writeHead(404).end(); return; }
      const relative = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
      const filename = path.resolve(distRoot, '.' + relative);
      const rel = path.relative(distRoot, filename);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || /\.epub$/iu.test(filename)) {
        response.writeHead(404).end(); return;
      }
      const bytes = await readFile(filename);
      response.writeHead(200, { 'Content-Type': mime[path.extname(filename)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(bytes.length) });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch { response.writeHead(404).end('Not found'); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); server.listen(port, '127.0.0.1', resolve);
  });
  options.onReady?.(server);
  return `http://127.0.0.1:${port}/`;
}
