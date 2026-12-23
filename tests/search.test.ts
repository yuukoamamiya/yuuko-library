import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadBooks, type Book } from '../src/lib/books.ts';
import { compareByUploadDate, indexEntry, matches, normalizeQuery } from '../src/lib/search.ts';
import { buildAuthors } from '../src/lib/authors.ts';
import { validateCategories } from '../src/lib/categories.ts';
import { buildSearchEntries } from '../src/lib/search-entries.ts';
import { loadSearchIndex } from '../src/lib/search-index.ts';

const entry = { id: 'example', title: '资本主义的起源：长远视角', authors: ['Ellen Meiksins Wood'], description: '历史与社会关系。', subjects: ['政治经济学'], categories: ['political-economy', 'history'] };
test('search index loading times out during the request and response body', async () => {
  await assert.rejects(loadSearchIndex(() => new Promise<Response>(() => {}), 10), /超时/u);
  const bodyResponse = { ok: true, json: () => new Promise<unknown>(() => {}) } as Response;
  await assert.rejects(loadSearchIndex(async () => bodyResponse, 10), /超时/u);
});
test('search index loading reports bad responses and malformed indexes, then can retry', async () => {
  await assert.rejects(loadSearchIndex(async () => new Response('', { status: 503 }), 100), /索引加载失败/u);
  await assert.rejects(loadSearchIndex(async () => new Response('null'), 100), /索引格式无效/u);
  let attempts = 0;
  const fetcher: typeof fetch = async () => {
    attempts++;
    if (attempts === 1) return new Promise<Response>(() => {});
    return new Response('[]');
  };
  await assert.rejects(loadSearchIndex(fetcher, 10), /超时/u);
  assert.deepEqual(await loadSearchIndex(fetcher, 100), []);
});
test('中文、作者、多词交集和分类组合搜索', () => {
  assert.equal(matches(entry, '资本 起源'), true);
  assert.equal(matches(entry, 'ＥＬＬＥＮ wood'), true);
  assert.equal(matches(entry, '社会', '政治经济学'), true);
  assert.equal(matches(entry, '社会', '哲学'), false);
  assert.equal(matches(entry, 'wood 不存在'), false);
  assert.equal(matches(entry, 'gemini'), false);
  assert.equal(matches({ ...entry, subjects: [] }, '', '未分类'), false);
});
test('分类与原始标签独立，关键词、分类、标签取交集', () => {
  assert.equal(matches(entry, 'wood', '政治经济学', 'history'), true);
  assert.equal(matches(entry, 'wood', '政治经济学', 'philosophy'), false);
  assert.equal(matches(entry, 'wood', '不存在', 'history'), false);
  assert.equal(matches(entry, '', '', 'political-economy'), true);
  assert.equal(matches({ ...entry, subjects: [] }, '', '', 'history'), true);
  assert.equal(matches(entry, 'history'), false);
  assert.doesNotThrow(() => validateCategories(['history', 'political-economy']));
  for (const categories of [[], ['unknown'], ['history', 'history'], ['history', 'political-economy', 'philosophy'], 'history']) {
    assert.throws(() => validateCategories(categories), /分类/u);
  }
});

test('ISBN 支持连字符、空格和全角输入，仍与关键词、分类和标签取交集', () => {
  const isbnEntry = indexEntry({ ...entry, id: '9780306406157' });
  for (const isbn of ['9780306406157', '978-0-306-40615-7', '978 0 306 40615 7', '９７８－０‑３０６－４０６１５－７']) {
    assert.equal(matches(isbnEntry, normalizeQuery(`wood ${isbn}`), '政治经济学', 'history'), true);
    assert.equal(matches(isbnEntry, isbn, '政治经济学', 'philosophy'), false);
    assert.equal(matches(isbnEntry, isbn, '哲学', 'history'), false);
    assert.equal(matches(entry, isbn), false);
  }
  assert.equal(matches(isbnEntry, '978-0-306-40615-8'), false);
  assert.equal(matches({ ...entry, id: 'example' }, 'example'), false);
});

test('索引保留原署名、支持登记姓名与别名，并按码点截断简介', () => {
  const sha256 = 'a'.repeat(64);
  const book: Book = {
    ...entry,
    schemaVersion: 1,
    authors: ['米夏埃尔·海因里希'],
    description: `${'文'.repeat(499)}🙂索引外内容`,
    cover: null,
    edition: { kind: 'transcription', model: null },
    file: { sha256, bytes: 1, filename: 'example.epub' },
    downloads: { r2Key: `books/example/${sha256}.epub`, r2Url: null, mirrors: {} },
    publishedAt: null,
    updatedAt: null,
  };
  const books = [book, { ...book, id: 'another', authors: ['Michael Heinrich'] }];
  const authors = buildAuthors(books, {
    schemaVersion: 1,
    authors: [{ name: 'Michael Heinrich', aliases: ['米夏埃尔·海因里希', 'M. Heinrich'] }],
  });
  const [first, second] = buildSearchEntries(books, authors);
  assert.deepEqual(first.authors, ['米夏埃尔·海因里希']);
  assert.deepEqual(second.authors, ['Michael Heinrich']);
  assert.equal(first.description, `${'文'.repeat(499)}🙂`);
  assert.equal(matches(first, 'michael heinrich', '政治经济学', 'history'), true);
  assert.equal(matches(first, 'm. heinrich'), true);
  assert.equal(matches(second, '米夏埃尔·海因里希'), true);
});

test('loadBooks orders by updatedAt, falls back to publishedAt, then title and ID', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-sort-'));
  const previousRoot = process.env.BOOK_SITE_ROOT;
  const dir = path.join(root, 'catalog/books');
  const makeBook = (id: string, title: string, publishedAt: string | null, updatedAt?: string): Book => ({
    schemaVersion: 1, id, title, authors: [], description: '', subjects: [], categories: ['history'], cover: null,
    edition: { kind: 'transcription', model: null }, file: { sha256: 'a'.repeat(64), bytes: 1, filename: `${id}.epub` },
    downloads: { r2Key: `books/${id}/a.epub`, r2Url: null, mirrors: {} }, publishedAt, updatedAt: updatedAt ?? null,
  });
  try {
    await mkdir(dir, { recursive: true });
    const books = [
      makeBook('old-book', 'Zeta', '2018-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'),
      makeBook('tie-title', 'Alpha', '2020-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'),
      makeBook('tie-id-z', 'Same', '2020-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'),
      makeBook('tie-id-a', 'Same', '2020-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'),
      makeBook('new-book', 'New', '2024-01-01T00:00:00.000Z'),
      makeBook('no-time', 'No time', null),
    ];
    for (const book of books) {
      const record: Partial<Book> = { ...book };
      if (book.id === 'new-book') delete record.updatedAt;
      await writeFile(path.join(dir, `${book.id}.json`), JSON.stringify(record));
    }
    process.env.BOOK_SITE_ROOT = root;
    assert.deepEqual((await loadBooks()).map(book => book.id), ['tie-title', 'tie-id-a', 'tie-id-z', 'old-book', 'new-book', 'no-time']);
  } finally {
    if (previousRoot === undefined) delete process.env.BOOK_SITE_ROOT;
    else process.env.BOOK_SITE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test('upload ordering uses publishedAt only, with title and ID ties and undated books last', () => {
  const entries = [
    { id: 'old-updated', title: 'Old', publishedAt: '2019-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'new-upload', title: 'New upload', publishedAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' },
    { id: 'tie-title', title: 'Alpha', publishedAt: '2024-01-01T00:00:00.000Z' },
    { id: 'tie-id-z', title: 'Same', publishedAt: '2024-01-01T00:00:00.000Z' },
    { id: 'tie-id-a', title: 'Same', publishedAt: '2024-01-01T00:00:00.000Z' },
    { id: 'no-date', title: 'No date', publishedAt: null },
  ];
  assert.deepEqual(entries.sort(compareByUploadDate).map(entry => entry.id),
    ['new-upload', 'tie-title', 'tie-id-a', 'tie-id-z', 'old-updated', 'no-date']);
});
