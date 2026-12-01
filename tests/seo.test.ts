import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Book } from '../src/lib/book.ts';
import {
  buildBookJsonLd,
  buildBreadcrumbJsonLd,
  buildCollectionPageJsonLd,
  serializeJsonLd,
} from '../src/lib/seo.ts';
import {
  authorSlug,
  buildAuthors,
  indexAuthors,
  validateAuthorRegistry,
  type AuthorRegistry,
} from '../src/lib/authors.ts';
import { authorPath, bookPath, categoryPath, tagPath } from '../src/lib/paths.ts';
import { buildTags, tagPageSet, tagPages } from '../src/lib/taxonomy.ts';
import { buildLlmsTxt } from '../src/lib/llms.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SITE = { url: 'https://example.com', title: '测试图书馆', description: '测试馆藏' };

const makeBook = (id: string, title: string, extra: Partial<Book> = {}): Book => ({
  schemaVersion: 1,
  id,
  title,
  authors: ['作者'],
  description: `${title}的简介`,
  subjects: [],
  categories: ['philosophy'],
  cover: null,
  edition: { kind: 'ai-translation', model: '测试模型' },
  file: { sha256: 'a'.repeat(64), bytes: 1024, filename: `${id}.epub` },
  downloads: { r2Key: `books/${id}/a.epub`, r2Url: null, mirrors: {} },
  publishedAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-02-01T00:00:00.000Z',
  ...extra,
});

test('JSON-LD serialization escapes script-breaking characters but stays valid JSON', () => {
  const value = { text: '</script><script>&\u2028\u2029' };
  const serialized = serializeJsonLd(value);
  assert.ok(!serialized.includes('</script>'));
  assert.ok(serialized.includes('\\u003c/script\\u003e'));
  assert.ok(serialized.includes('\\u0026'));
  assert.ok(serialized.includes('\\u2028'));
  assert.ok(serialized.includes('\\u2029'));
  assert.deepEqual(JSON.parse(serialized), value);
});

test('Book JSON-LD carries ISBN, author page, dates, genre and absolute image', () => {
  const book = makeBook('9787305231148', '资本论导读', {
    authors: ['Michael Heinrich'],
    subjects: ['黑格尔', '价值形式'],
    categories: ['philosophy', 'political-economy'],
    cover: '/covers/9787305231148/a.jpg',
  });
  const node = buildBookJsonLd(book, {
    site: SITE,
    authorLinks: [{ name: 'Michael Heinrich', url: '/authors/michael-heinrich/' }],
    genres: ['哲学', '政治经济学'],
    image: '/covers/9787305231148/a.jpg',
  });
  assert.equal(node['@type'], 'Book');
  assert.equal(node['@id'], 'https://example.com/books/9787305231148/#book');
  assert.equal(node.url, 'https://example.com/books/9787305231148/');
  assert.deepEqual(node.author, [{
    '@type': 'Person',
    '@id': 'https://example.com/authors/michael-heinrich/#person',
    name: 'Michael Heinrich',
    url: 'https://example.com/authors/michael-heinrich/',
  }]);
  assert.equal(node.bookFormat, 'https://schema.org/EBook');
  assert.equal(node.inLanguage, 'zh-CN');
  assert.equal(node.datePublished, '2025-01-01T00:00:00.000Z');
  assert.equal(node.dateModified, '2025-02-01T00:00:00.000Z');
  assert.deepEqual(node.genre, ['哲学', '政治经济学']);
  assert.equal(node.keywords, '黑格尔, 价值形式');
  assert.equal(node.image, 'https://example.com/covers/9787305231148/a.jpg');
  assert.equal(node.isbn, '9787305231148');
});

test('Book JSON-LD omits isbn for catalog IDs and keeps unlinked authors plain', () => {
  const node = buildBookJsonLd(makeBook('agrarian-class-structure', '农业阶级结构'), {
    site: SITE,
    authorLinks: [null],
  });
  assert.ok(!('isbn' in node));
  assert.deepEqual(node.author, [{ '@type': 'Person', name: '作者' }]);
  assert.equal(node['@id'], 'https://example.com/books/agrarian-class-structure/#book');
});

test('Breadcrumb positions start at 1 and URLs are absolute', () => {
  const crumb = buildBreadcrumbJsonLd(SITE, [
    { name: '首页', url: '/' },
    { name: '哲学', url: '/categories/philosophy/' },
    { name: '资本论导读', url: '/books/9787305231148/' },
  ]);
  assert.deepEqual(crumb.itemListElement, [
    { '@type': 'ListItem', position: 1, name: '首页', item: 'https://example.com/' },
    { '@type': 'ListItem', position: 2, name: '哲学', item: 'https://example.com/categories/philosophy/' },
    { '@type': 'ListItem', position: 3, name: '资本论导读', item: 'https://example.com/books/9787305231148/' },
  ]);
});

test('path helpers encode their segments', () => {
  assert.equal(bookPath('9787305231148'), '/books/9787305231148/');
  assert.equal(categoryPath('political-economy'), '/categories/political-economy/');
  assert.equal(tagPath('德国古典哲学'), `/tags/${encodeURIComponent('德国古典哲学')}/`);
  assert.equal(authorPath('迪特·亨利希'), `/authors/${encodeURIComponent('迪特·亨利希')}/`);
});

test('author slugs keep ASCII names readable and merge script variants', () => {
  assert.equal(authorSlug('Slavoj Žižek'), 'slavoj-zizek');
  assert.equal(authorSlug('Søren Mau'), 'soren-mau');
  assert.equal(authorSlug('  Anton Koch '), 'anton-koch');
  assert.equal(authorSlug('迪特·亨利希'), '迪特·亨利希');
  assert.equal(authorPath('迪特·亨利希'), `/authors/${encodeURIComponent('迪特·亨利希')}/`);
});

test('buildAuthors merges registered original and Chinese names with kind counts', () => {
  const books = [
    makeBook('9781583678947', 'How to Read Marx', { authors: ['Michael Heinrich'], publishedAt: '2026-01-02T00:00:00Z' }),
    makeBook('9783896914545', 'Kritik der politischen Ökonomie', { authors: ['Michael Heinrich'], publishedAt: '2026-01-01T00:00:00Z' }),
    makeBook('9787305231148', '政治经济学批判', {
      authors: ['米夏埃尔·海因里希'],
      edition: { kind: 'transcription', model: null },
      publishedAt: '2026-01-03T00:00:00Z',
    }),
  ];
  const registry: AuthorRegistry = {
    schemaVersion: 1,
    authors: [{ id: 'michael-heinrich', name: 'Michael Heinrich', aliases: ['米夏埃尔·海因里希'] }],
  };
  const groups = buildAuthors(books, registry);
  assert.equal(groups.length, 1);
  const [group] = groups;
  assert.equal(group.id, 'michael-heinrich');
  assert.equal(group.name, 'Michael Heinrich');
  assert.equal(group.path, '/authors/michael-heinrich/');
  assert.equal(group.books.length, 3);
  assert.deepEqual(group.kindCounts, { 'ai-translation': 2, transcription: 1 });
  assert.deepEqual(group.books.map(book => book.id), ['9787305231148', '9781583678947', '9783896914545']);
  assert.equal(group.namesInUse.length, 2);
  assert.ok(group.namesInUse.includes('Michael Heinrich'));
  assert.ok(group.namesInUse.includes('米夏埃尔·海因里希'));
  assert.deepEqual(group.aliases, ['米夏埃尔·海因里希']);
  const index = indexAuthors(groups);
  assert.equal(index.get('米夏埃尔·海因里希')?.id, 'michael-heinrich');
});

test('buildAuthors merges identical slugs even without a registry entry', () => {
  const groups = buildAuthors([
    makeBook('first', '第一本', { authors: ['Slavoj Žižek'] }),
    makeBook('second', '第二本', { authors: ['Slavoj Zizek'] }),
  ], { schemaVersion: 1, authors: [] });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, 'slavoj-zizek');
  assert.equal(groups[0].books.length, 2);
  assert.equal(groups[0].name, 'Slavoj Žižek');
  assert.equal(groups[0].kindCounts['ai-translation'], 2);
});

test('author registry rejects conflicting aliases and bad schema', () => {
  assert.throws(() => validateAuthorRegistry({ schemaVersion: 1, authors: [{ name: 'A', aliases: ['B'] }, { name: 'B' }] }), /冲突/u);
  assert.throws(() => validateAuthorRegistry({ schemaVersion: 1, authors: [{ name: 'A', aliases: ['A'] }] }), /别名/u);
  assert.throws(() => validateAuthorRegistry({ schemaVersion: 2, authors: [] }), /schemaVersion/u);
  assert.throws(() => validateAuthorRegistry({ schemaVersion: 1, authors: [{ id: 'a/b', name: 'A' }] }), /id/u);
  assert.throws(() => validateAuthorRegistry({ schemaVersion: 1, authors: [{ name: 'A' }, { name: 'A' }] }), /冲突/u);
});

test('buildTags orders books and tagPages hides single-book tags', () => {
  const books = [
    makeBook('older', '旧书', { subjects: ['黑格尔'], publishedAt: '2025-01-01T00:00:00Z' }),
    makeBook('newer', '新书', { subjects: ['黑格尔', '逻辑学'], publishedAt: '2026-01-01T00:00:00Z' }),
    makeBook('third', '第三本', { subjects: ['逻辑学'] }),
    makeBook('single', '孤本', { subjects: ['康德'] }),
  ];
  const tags = buildTags(books);
  const hegel = tags.find(entry => entry.tag === '黑格尔');
  assert.ok(hegel);
  assert.deepEqual(hegel.books.map(book => book.id), ['newer', 'older']);
  assert.equal(hegel.path, `/tags/${encodeURIComponent('黑格尔')}/`);
  assert.deepEqual(tagPages(books).map(entry => entry.tag).sort(), ['黑格尔', '逻辑学'].sort());
  assert.ok(tagPageSet(books).has('黑格尔'));
  assert.ok(!tagPageSet(books).has('康德'));
});

test('buildLlmsTxt includes site summary, sections, ISBN and author links', () => {
  const books = [
    makeBook('9787305231148', '资本论导读 [上]', {
      authors: ['Michael Heinrich'],
      subjects: ['黑格尔'],
      description: '第一行\n\n第二行   多余空白',
    }),
    makeBook('9781583678947', 'How to Read Marx', { authors: ['Michael Heinrich'], subjects: ['黑格尔'] }),
    makeBook('agrarian-class-structure', '中文版', {
      authors: ['米夏埃尔·海因里希'],
      edition: { kind: 'transcription', model: null },
    }),
  ];
  const registry: AuthorRegistry = {
    schemaVersion: 1,
    authors: [{ id: 'michael-heinrich', name: 'Michael Heinrich', aliases: ['米夏埃尔·海因里希'] }],
  };
  const authors = buildAuthors(books, registry);
  const text = buildLlmsTxt({
    siteUrl: 'https://example.com',
    siteTitle: '测试图书馆',
    siteSummary: '测试馆藏',
    books,
    authors,
    tags: buildTags(books),
    categories: [{ id: 'philosophy', label: '哲学' }],
  });
  assert.ok(text.startsWith('# 测试图书馆\n'));
  assert.ok(text.includes('> 测试馆藏'));
  assert.ok(text.includes('## 分类'));
  assert.ok(text.includes('- [哲学](https://example.com/categories/philosophy/)：3 本'));
  assert.ok(text.includes('## 标签'));
  assert.ok(text.includes(`- [黑格尔](https://example.com/tags/${encodeURIComponent('黑格尔')}/)：2 本`));
  assert.ok(text.includes('## 作者'));
  assert.ok(text.includes('- [Michael Heinrich](https://example.com/authors/michael-heinrich/)：3 本（AI 译本 2、中文出版物转录 1；其他署名：米夏埃尔·海因里希）'));
  assert.ok(text.includes('## 馆藏'));
  assert.ok(text.includes('ISBN 9787305231148'));
  assert.ok(text.includes('馆藏编号 agrarian-class-structure'));
  assert.ok(text.includes('AI 翻译（测试模型）'));
  assert.ok(text.includes('中文出版物转录'));
  assert.ok(text.includes('更新 2025-02-01'));
  assert.ok(text.includes('资本论导读 \\[上\\]'));
  assert.ok(!text.includes('第一行\n'));
  assert.ok(text.endsWith('\n'));
});

test('buildCollectionPageJsonLd links the ItemList to the website', () => {
  const node = buildCollectionPageJsonLd(SITE, {
    url: '/categories/philosophy/',
    name: '哲学 · 分类',
    description: '哲学分类',
    items: [{ name: '资本论导读', url: '/books/9787305231148/' }],
  });
  assert.equal(node['@type'], 'CollectionPage');
  assert.equal(node['@id'], 'https://example.com/categories/philosophy/#collection');
  assert.deepEqual(node.isPartOf, { '@id': 'https://example.com/#website' });
  assert.equal((node.mainEntity as Record<string, unknown>).numberOfItems, 1);
});

test('repository catalog/authors.json is valid', async () => {
  const registry = JSON.parse(await readFile(path.join(ROOT, 'catalog/authors.json'), 'utf8'));
  assert.doesNotThrow(() => validateAuthorRegistry(registry));
});
