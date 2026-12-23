import test from 'node:test';
import assert from 'node:assert/strict';
import { commentIssueSearchUrl, commentIssueTerm, COMMENTS_REPOSITORY } from '../src/lib/comments';

test('comment issue identity is derived only from the stable book ID', () => {
  assert.equal(commentIssueTerm('stable-book-42'), 'book:stable-book-42');
  const url = new URL(commentIssueSearchUrl(commentIssueTerm('stable-book-42')));
  assert.equal(url.hostname, 'github.com');
  assert.equal(url.pathname, `/${COMMENTS_REPOSITORY}/issues`);
  assert.match(url.searchParams.get('q') ?? '', /book:stable-book-42/);
});

test('the comments component keeps reads same-origin and delays the third-party editor', async () => {
  const { readFile } = await import('node:fs/promises');
  const component = await readFile(new URL('../src/components/BookComments.astro', import.meta.url), 'utf8');
  assert.match(component, /data-comments-repository=\{COMMENTS_REPOSITORY\}/u);
  assert.match(component, /fetch\(`\/api\/comments\/\$\{encodeURIComponent\(bookId\)\}`[\s\S]*?referrerPolicy: 'no-referrer'/u);
  assert.match(component, /rootMargin: '600px'/u);
  assert.match(component, /controller\.abort\(\), 5000/u);
  assert.match(component, /const startUtterances = \(\) =>[\s\S]*?https:\/\/utteranc\.es\/client\.js/u);
  assert.match(component, /try \{ if \(session\) window\.localStorage\.setItem\('utterances-session', session\); \}[\s\S]*?finally \{[\s\S]*?params\.delete\('utterances'\)/u);
  assert.match(component, /issues\/\$\{data\.issueNumber\}#issuecomment-\$\{item\.id\}/u);
  assert.match(component, /body\.textContent = item\.body/u);
  assert.match(component, /data-write disabled/u);
  assert.match(component, /data-preview=\{preview \? 'true' : 'false'\}/u);
  const url = new URL(commentIssueSearchUrl(commentIssueTerm('same-book')));
  assert.equal(url.pathname, `/${COMMENTS_REPOSITORY}/issues`);
  assert.ok(url.searchParams.get('q')?.includes('book:same-book'));
});
