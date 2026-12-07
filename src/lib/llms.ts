import type { Book } from './book';
import type { AuthorGroup } from './authors';
import type { TagEntry } from './taxonomy';
import { TAG_PAGE_MIN_BOOKS } from './taxonomy';
import { isIsbn13 } from './isbn';
import { authorPath, bookPath, categoryPath, tagPath } from './paths';

export interface LlmsOptions {
  siteUrl: string;
  siteTitle: string;
  siteSummary: string;
  books: Book[];
  authors: AuthorGroup[];
  tags: TagEntry[];
  categories: readonly { id: string; label: string }[];
}

const absolute = (siteUrl: string, value: string) =>
  new URL(value, siteUrl).href.replace(/[()]/gu, char => (char === '(' ? '%28' : '%29'));
const linkText = (value: string) => value.replace(/[[\]]/gu, character => `\\${character}`);
const collapse = (value: string) => value.replace(/\s+/gu, ' ').trim();
const truncate = (value: string, limit: number) => {
  const characters = Array.from(value);
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : value;
};

function bookLine(book: Book, siteUrl: string): string {
  const title = collapse(book.title);
  const authors = book.authors.map(collapse).filter(Boolean);
  const details = [authors.join('、') || '作者未提供'];
  details.push(isIsbn13(book.id) ? `ISBN ${book.id}` : `馆藏编号 ${book.id}`);
  details.push(book.edition.kind === 'ai-translation'
    ? `AI 翻译（${collapse(book.edition.model)}）`
    : '中文出版物转录');
  const updated = (book.updatedAt ?? book.publishedAt)?.slice(0, 10);
  if (updated) details.push(`更新 ${updated}`);
  const summary = truncate(collapse(book.description), 120);
  if (summary) details.push(summary);
  return `- [${linkText(title)}](${absolute(siteUrl, bookPath(book.id))})：${details.join('；')}`;
}

function authorLine(author: AuthorGroup, siteUrl: string): string {
  const kinds = `AI 译本 ${author.kindCounts['ai-translation']}、中文出版物转录 ${author.kindCounts.transcription}`;
  const aliases = author.aliases.length > 0
    ? `；其他署名：${author.aliases.map(alias => linkText(collapse(alias))).join('、')}`
    : '';
  return `- [${linkText(collapse(author.name))}](${absolute(siteUrl, authorPath(author.id))})：${author.books.length} 本（${kinds}${aliases}）`;
}

/** Build `/llms.txt` (llmstxt.org style) so generative engines can read the collection. */
export function buildLlmsTxt(options: LlmsOptions): string {
  const { siteUrl, siteTitle, siteSummary, books, authors, tags, categories } = options;
  const categoryCounts = new Map<string, number>(categories.map(category => [category.id, 0]));
  for (const book of books) {
    for (const id of book.categories) {
      const count = categoryCounts.get(id);
      if (count !== undefined) categoryCounts.set(id, count + 1);
    }
  }

  const categoryLines = categories.map(category =>
    `- [${linkText(category.label)}](${absolute(siteUrl, categoryPath(category.id))})：${categoryCounts.get(category.id) ?? 0} 本`);
  const tagLines = tags
    .filter(entry => entry.books.length >= TAG_PAGE_MIN_BOOKS)
    .map(entry => `- [${linkText(entry.tag)}](${absolute(siteUrl, tagPath(entry.tag))})：${entry.books.length} 本`);

  return [
    `# ${siteTitle}`,
    '',
    `> ${collapse(siteSummary)}`,
    '',
    `- 站点：${absolute(siteUrl, '/')}`,
    '- 语言：zh-CN',
    `- 藏书：${books.length} 本`,
    `- 作者：${authors.length} 位`,
    `- 关于：${absolute(siteUrl, '/about/')}`,
    `- 作者索引：${absolute(siteUrl, '/authors/')}`,
    `- RSS：${absolute(siteUrl, '/rss.xml')}`,
    '',
    '## 分类',
    ...categoryLines,
    '',
    '## 标签',
    ...(tagLines.length > 0 ? tagLines : ['暂无达到独立页面数量的标签。']),
    '',
    '## 作者',
    ...authors.map(author => authorLine(author, siteUrl)),
    '',
    '## 馆藏',
    ...books.map(book => bookLine(book, siteUrl)),
    '',
  ].join('\n');
}
