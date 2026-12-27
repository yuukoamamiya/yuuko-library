import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { readCatalog } from '../../tools/catalog.ts';
import { readRegistry } from '../../src/lib/authors.server.ts';
import { buildAuthors } from '../../src/lib/authors.ts';
import { CATEGORIES } from '../../src/lib/categories.ts';
import { isIsbn13 } from '../../src/lib/isbn.ts';

const origin = 'https://library.test';
const dist = path.resolve('dist');
const books = await readCatalog(process.cwd());
const book = books.find(item => isIsbn13(item.id) && item.subjects.length && item.downloads.r2Url);
assert.ok(book, '浏览器测试需要一本已发布且带标签和 ISBN 的书');
const sample = book;
const detail = '/books/' + sample.id + '/';
const headers = await readFile(path.join(dist, '_headers'), 'utf8');
const csp = headers.match(/Content-Security-Policy:\s*([^\r\n]+)/i)?.[1];
assert.ok(csp, '缺少站点 CSP');
let browser: Browser;

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BOOK_TEST_BROWSER || undefined });
});
after(async () => { await browser?.close(); });

async function openPage(t: TestContext, javaScriptEnabled = true) {
  const context = await browser.newContext({
    baseURL: origin, javaScriptEnabled, serviceWorkers: 'block', viewport: { width: 320, height: 720 },
  });
  const errors: string[] = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  // Serve only the built site. No listener, external requests, GitHub sessions or real downloads.
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const name = decodeURIComponent(url.pathname).replace(/\/$/, '/index.html');
    const file = path.resolve(dist, '.' + name);
    if (!file.startsWith(dist + path.sep)) return route.abort();
    await route.fulfill({ path: file, headers: { 'Content-Security-Policy': csp! } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  return page;
}

async function assertFits(page: Page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, page.url());
}

test('320px 书架组合筛选、刷新恢复与清除', async t => {
  const page = await openPage(t);
  await page.goto('/');
  await assertFits(page);
  const cards = page.locator('#book-grid [data-book-id]:visible');
  assert.equal(await cards.count(), books.length);
  assert.ok(await page.locator('.cover-stage[style*="data:image"]').count() <= 4);
  assert.equal(await page.locator('.book-card:nth-child(n+5) img:not([loading="lazy"])').count(), 0);
  const isbn = sample.id.slice(0, 3) + '-' + sample.id.slice(3);
  const category = sample.categories[0], subject = sample.subjects[0];
  await page.locator('#book-search').fill(isbn);
  await page.locator('[data-category="' + category + '"]').click();
  await page.locator('#tag-filter').fill(subject);
  await page.locator('#sort-order').selectOption('title');
  await page.waitForURL(({ searchParams: p }) => p.get('q') === isbn && p.get('category') === category
    && p.get('subject') === subject && p.get('sort') === 'title');
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.first().getAttribute('data-book-id'), sample.id);
  await page.reload();
  await page.locator('#reset-filters').waitFor();
  assert.equal(await cards.count(), 1);
  assert.equal(await page.locator('#book-search').inputValue(), isbn);
  assert.equal(await page.locator('#tag-filter').inputValue(), subject);
  assert.equal(await page.locator('#sort-order').inputValue(), 'title');
  assert.equal(await page.locator('[data-category][aria-pressed="true"]').getAttribute('data-category'), category);
  const excluded = CATEGORIES.find(({ id }) => !sample.categories.includes(id))!;
  await page.locator('[data-category="' + excluded.id + '"]').click();
  await page.locator('#empty-state').waitFor();
  await page.locator('[data-category="' + category + '"]').click();
  await page.locator('#empty-state').waitFor({ state: 'hidden' });
  await page.locator('#tag-filter').fill('不存在的标签-__browser_test__');
  await page.locator('#empty-state').waitFor();
  assert.equal(await cards.count(), 0);
  await page.locator('#empty-reset').click();
  assert.equal(await cards.count(), books.length);
  assert.equal(new URL(page.url()).search, '');
  await assertFits(page);
});

test('用作者别名可以找到同一作者的其他署名，书卡保持原文', async t => {
  const page = await openPage(t);
  const authors = buildAuthors(books, await readRegistry(process.cwd()));
  const author = authors.find(group => group.aliases.length && group.namesInUse.length > 1);
  assert.ok(author, '需要一位同时使用不同署名的作者');
  const alias = author.aliases[0];
  await page.goto('/?q=' + encodeURIComponent(alias));
  await page.locator('#reset-filters').waitFor();
  for (const item of author.books) {
    const card = page.locator('#book-grid [data-book-id="' + item.id + '"]');
    assert.ok(await card.isVisible(), item.title);
    assert.equal(await card.locator('.book-author').textContent(), item.authors.join(' / '));
  }
});

test('评论失败可重试，编辑器按需加载，返回后保留列表与键盘焦点', async t => {
  const page = await openPage(t);
  let reads = 0, editors = 0;
  const createdAt = '2026-01-02T00:00:00Z';
  await page.route(origin + '/api/comments/' + sample.id, route => {
    if (++reads === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: {
      bookId: sample.id, issueNumber: 7, locked: false, count: 1, syncedAt: createdAt,
      comments: [{ id: 42, author: 'reader', body: '第一次阅读 <b>原文</b>', createdAt, edited: false }],
    } });
  });
  await page.route('https://utteranc.es/client.js', route => {
    editors++;
    return route.fulfill({
      contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': origin },
      body: "const frame=document.createElement('iframe'); frame.src='https://utteranc.es/mock'; document.currentScript.after(frame);",
    });
  });
  await page.route('https://utteranc.es/mock', route => route.fulfill({ contentType: 'text/html', body: '<textarea></textarea>' }));
  await page.goto(detail);
  await page.locator('[data-comments]').scrollIntoViewIfNeeded();
  await page.locator('[data-status] .comments-retry').click();
  await page.locator('.comment-body').waitFor();
  assert.equal(await page.locator('.comment-body').textContent(), '第一次阅读 <b>原文</b>');
  assert.equal(reads, 2);
  assert.equal(editors, 0);
  await page.locator('[data-write]').click();
  await page.frameLocator('[data-embed] iframe').locator('textarea').fill('未提交的草稿');
  assert.equal(await page.locator('[data-embed] script').getAttribute('issue-number'), '7');
  assert.equal(await page.locator('[data-list]').isVisible(), false);
  await page.locator('[data-back]').click();
  assert.equal(await page.locator('[data-write]:focus').count(), 1);
  assert.equal(await page.locator('.comment-body').isVisible(), true);
  assert.equal(await page.locator('[data-sync]').isVisible(), true);
  await assertFits(page);
  await page.locator('[data-write]').click();
  assert.equal(await page.frameLocator('[data-embed] iframe').locator('textarea').inputValue(), '未提交的草稿');
  assert.equal(editors, 1);
});

test('更新日志按日期倒序展示，未记录的书跳过该栏，关闭 JavaScript 后可读', async t => {
  const page = await openPage(t, false);
  const recorded = books.find(item => item.changelog?.length && item.edition.kind === 'ai-translation' && item.edition.proofreader);
  const other = books.find(item => !item.changelog?.length);
  assert.ok(recorded?.changelog && recorded.edition.kind === 'ai-translation' && other);
  await page.goto('/books/' + recorded.id + '/');
  const rows = page.locator('.changelog li');
  const expected = recorded.changelog.toSorted((a, b) => b.date.localeCompare(a.date));
  assert.deepEqual(await rows.locator('p').allTextContents(), expected.map(item => item.note));
  assert.deepEqual(await rows.locator('time').evaluateAll(times => times.map(time => time.getAttribute('datetime'))), expected.map(item => item.date));
  assert.match(await page.locator('#changelog-heading').innerText(), /03\s*更新日志/u);
  assert.match(await page.locator('#comments-heading').innerText(), /^04/u);
  const models = await page.locator('.edition-table .edition-label').allInnerTexts();
  assert.deepEqual(models.map(text => text.replace('✧', '').trim()), [recorded.edition.model, recorded.edition.proofreader]);
  await assertFits(page);
  await page.goto('/books/' + other.id + '/');
  assert.equal(await page.locator('.changelog').count(), 0);
  assert.match(await page.locator('#comments-heading').innerText(), /^03/u);
});

test('关闭 JavaScript 时仍能查看书名和使用直链下载', async t => {
  const page = await openPage(t, false);
  await page.goto(detail);
  assert.equal(await page.locator('h1').innerText(), sample.title);
  const download = page.locator('a.download-button');
  assert.equal(await download.isVisible(), true);
  assert.equal(await download.getAttribute('href'), sample.downloads.r2Url);
  await assertFits(page);
});
