import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, readdir, mkdir, cp, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import yazl from 'yazl';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
function run(args: string[], siteRoot?: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'tools/book/cli.ts', ...args, '--json'], {
    cwd: ROOT, encoding: 'utf8',
    env: siteRoot ? { ...process.env, BOOK_SITE_ROOT: siteRoot } : process.env,
  });
}
async function isolatedRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-cli-root-'));
  await mkdir(path.join(root, 'catalog/books'), { recursive: true });
  await mkdir(path.join(root, 'public'), { recursive: true });
  await mkdir(path.join(root, 'tools'), { recursive: true });
  for (const name of ['favicon.ico', 'favicon-32x32.png', 'favicon-192x192.png', 'apple-touch-icon.png']) {
    await cp(path.join(ROOT, 'public', name), path.join(root, 'public', name));
  }
  await cp(path.join(ROOT, 'public/about'), path.join(root, 'public/about'), { recursive: true });
  await cp(path.join(ROOT, 'src'), path.join(root, 'src'), { recursive: true });
  for (const name of ['astro.config.mjs', 'site.config.json', 'package.json', 'tsconfig.json']) {
    await cp(path.join(ROOT, name), path.join(root, name));
  }
  // The site lives outside the checkout; node_modules is resolved through this junction.
  await symlink(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  return root;
}
async function existingBook() {
  const sha = 'a'.repeat(64);
  return {
    schemaVersion: 1, id: '9780000000026', title: '既有书', authors: ['作者'], description: '', subjects: [], categories: ['history'], cover: null,
    edition: { kind: 'ai-translation', model: '模型', proofreader: '校对模型甲' },
    changelog: [{ date: '2026-01-01', note: '首次上架。' }],
    file: { sha256: sha, bytes: 1, filename: 'existing.epub' },
    downloads: { r2Key: `books/9780000000026/${sha}.epub`, r2Url: null, mirrors: {
      baidu: { provider: 'baidu', url: 'https://pan.baidu.com/s/Abcde_12', code: 'a1b2', fileSha256: sha,
        verifiedAt: '2026-01-01T00:00:00Z', meta: { fsId: '1', shareId: '2', path: '/yuuko-library/existing.epub', expiresAt: null } },
    } },
    publishedAt: null, updatedAt: null,
  };
}
async function epubFile(dir: string) {
  const epub = path.join(dir, '测试.epub');
  const zip = new yazl.ZipFile(); const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => { zip.outputStream.on('data', chunk => chunks.push(chunk)); zip.outputStream.on('end', resolve); zip.outputStream.on('error', reject); });
  zip.addBuffer(Buffer.from('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'), 'META-INF/container.xml');
  zip.addBuffer(Buffer.from('<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>同名书籍</dc:title><dc:creator>作者</dc:creator><dc:description>简介</dc:description></metadata></package>'), 'book.opf');
  zip.end(); await done; await writeFile(epub, Buffer.concat(chunks));
  return epub;
}

test('批量准备真实快照，转录本无模型，校验通过，源文件修改不影响预览，快照篡改被拒绝', async () => {
  const root = await isolatedRoot();
  await mkdir(path.join(root, '.local'), { recursive: true });
  const dir = await mkdtemp(path.join(root, '.local', 'test-cli-'));
  let planDir: string | undefined;
  let updatePlanDir: string | undefined;
  try {
    const bookFile = path.join(root, 'catalog/books', '9780000000026.json');
    await writeFile(bookFile, JSON.stringify(await existingBook(), null, 2));
    const beforeCatalog = await readdir(path.join(root, 'catalog/books'));
    const epub = await epubFile(dir);
    const manifest = path.join(dir, 'manifest.json');
    const change = { date: '2026-01-02', note: '修正 <标题> 中的错字。' };
    await writeFile(manifest, JSON.stringify([
      { id: '9780000000002', epub, model: '用户指定模型', categories: ['philosophy'] },
      { id: '9780000000019', epub, kind: 'transcription', categories: ['history'] },
      { id: '9780000000026', epub, model: '模型', update: true, change },
    ]));
    const prepared = run(['prepare', '--manifest', manifest], root);
    assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
    const output = JSON.parse(prepared.stdout); const id = output.planId;
    planDir = path.join(root, '.local/plans', id);
    const plan = JSON.parse(await readFile(path.join(planDir, 'plan.json'), 'utf8'));
    assert.equal(plan.books.length, 3);
    assert.deepEqual(plan.books[1].edition, { kind: 'transcription', model: null });
    assert.deepEqual(plan.books[1].categories, ['history']);
    const invalid = run(['prepare', '--id', '9780000000026', '--epub', epub, '--model', '模型', '--category', 'unknown'], root);
    assert.equal(invalid.status, 2);
    const missingCategory = run(['prepare', '--id', '9780000000026', '--epub', epub, '--model', '模型'], root);
    assert.equal(missingCategory.status, 2);
    assert.match(missingCategory.stdout, /新增必须指定 --category/u);
    const existing = JSON.parse(await readFile(bookFile, 'utf8'));
    assert.deepEqual(plan.books[2].changelog, [...existing.changelog, change]);
    assert.ok(!plan.changes[2].warnings.some((warning: string) => warning.includes('未填写修订说明')));
    const report = await readFile(path.join(planDir, 'report.md'), 'utf8');
    assert.ok(report.includes('修订说明：2026-01-02 修正 <标题> 中的错字。'));
    assert.ok(report.includes('校对模型：校对模型甲'));
    const page = await readFile(path.join(planDir, 'site/dist/books/9780000000026/index.html'), 'utf8');
    assert.match(page, /修正 &lt;标题&gt; 中的错字。.*首次上架。/su);
    const updated = run(['prepare', '--id', existing.id, '--update', '--epub', epub, '--model', '模型'], root);
    assert.equal(updated.status, 0, updated.stderr + updated.stdout);
    updatePlanDir = path.join(root, '.local/plans', JSON.parse(updated.stdout).planId);
    const updatedPlan = JSON.parse(await readFile(path.join(updatePlanDir, 'plan.json'), 'utf8'));
    assert.deepEqual(updatedPlan.books[0].categories, existing.categories);
    assert.deepEqual(updatedPlan.books[0].edition, existing.edition);
    assert.deepEqual(updatedPlan.books[0].changelog, existing.changelog);
    assert.ok(updatedPlan.changes[0].warnings.some((warning: string) => warning.includes('未填写修订说明')));
    assert.deepEqual(updatedPlan.books[0].downloads.mirrors, {});
    assert.ok(updatedPlan.changes[0].warnings.some((warning: string) => /网盘/u.test(warning)));
    assert.deepEqual(await readdir(path.join(root, 'catalog/books')), beforeCatalog);
    const validation = run(['validate', '--plan', id], root);
    assert.equal(validation.status, 0, validation.stderr + validation.stdout);
    await writeFile(epub, '原文件已经变化');
    const frozen = run(['status', '--plan', id], root);
    assert.equal(frozen.status, 0, frozen.stderr + frozen.stdout);
    assert.equal(run(['publish', '--plan', id], root).status, 2);
    const index = await readFile(path.join(planDir, 'site/dist/index.html'), 'utf8');
    assert.match(index, /同名书籍/u); assert.match(index, /中文出版物转录/u);
    const transcription = await readFile(path.join(planDir, 'site/dist/books/9780000000019/index.html'), 'utf8');
    assert.doesNotMatch(transcription, /<dt>翻译模型<\/dt>/u);
    await writeFile(path.join(planDir, 'site/dist/index.html'), 'modified');
    const stale = run(['status', '--plan', id], root);
    assert.equal(stale.status, 3); assert.equal(JSON.parse(stale.stdout).status, 'stale');
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (planDir) await rm(planDir, { recursive: true, force: true });
    if (updatePlanDir) await rm(updatePlanDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('book prepare no longer accepts the unused baidu plan flag', () => {
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.doesNotMatch(help.stdout, /--baidu/u);
  const result = run(['prepare', '--id', 'unused-flag-check', '--epub', 'book.epub', '--model', '模型', '--baidu', 'optional']);
  assert.notEqual(result.status, 0);
});

test('旧 schema1 分类快照仅可只读报告为 stale，不能被其他服务接受', async () => {
  const { randomUUID } = await import('node:crypto');
  const planId = `p-${randomUUID()}`;
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-cli-legacy-'));
  const dir = path.join(root, '.local', 'plans', planId);
  const book = {
    schemaVersion: 1, id: 'legacy-category-check', title: '旧分类快照', authors: ['作者'], description: '', subjects: [],
    cover: null, edition: { kind: 'transcription', model: null },
    file: { sha256: 'a'.repeat(64), bytes: 17, filename: 'legacy.epub' },
    downloads: { r2Key: `books/legacy-category-check/${'a'.repeat(64)}.epub`, r2Url: null, mirrors: {
      baidu: { provider: 'baidu', url: 'https://pan.baidu.com/s/abcdefg', code: '1234', fileSha256: 'a'.repeat(64),
        verifiedAt: '2026-01-01T00:00:00Z', meta: { fsId: '123', shareId: '456', path: '/legacy.epub', expiresAt: null } } } },
    publishedAt: null, updatedAt: null,
  };
  const plan = {
    schemaVersion: 1, id: planId, status: 'prepared', createdAt: '2026-01-01T00:00:00Z',
    baseFingerprint: 'b'.repeat(64), reviewHash: 'c'.repeat(64), inventory: { 'site/catalog/books/legacy-category-check.json': 'd'.repeat(64) },
    books: [book], changes: [{ id: book.id, operation: 'add', warnings: ['旧提示'] }],
  };
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify(plan));
    const status = run(['status', '--plan', planId], root);
    assert.equal(status.status, 3, status.stderr + status.stdout);
    const result = JSON.parse(status.stdout);
    assert.equal(result.status, 'stale');
    assert.equal(result.planId, planId);
    assert.equal(result.data.books, 1);
    assert.match(result.data.blockers[0], /categories.*重新 prepare/u);
    assert.deepEqual(result.warnings, ['legacy-category-check: 旧提示']);
    assert.equal(result.error, null);

    const { readPlan, requireCurrentPlan } = await import('../tools/book/plan.ts');
    await assert.rejects(readPlan(root, planId), /核心字段/u);
    await assert.rejects(requireCurrentPlan(root, planId), /核心字段/u);

    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ ...plan, books: [{ ...book, id: '../invalid-id' }],
      changes: [{ id: '../invalid-id', operation: 'add', warnings: [] }] }));
    const invalid = run(['status', '--plan', planId], root);
    assert.equal(invalid.status, 3);
    assert.equal(JSON.parse(invalid.stdout).status, 'failed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
