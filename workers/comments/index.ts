import { commentIssueTerm, COMMENTS_REPOSITORY } from '../../src/lib/comments';
import { isIsbn13 } from '../../src/lib/isbn';

const CACHE_KEY = 'comments:v1';
const MAX_ISSUE_PAGES = 100;
const MAX_COMMENT_PAGES = 500;
const MAX_UPSTREAM_REQUESTS = 100;
const MAX_MATCHED_ISSUES = 500;
const MAX_COMMENTS = 50_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 2_000_000;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const GITHUB_API = 'https://api.github.com';

type Comment = { id: number; author: string; body: string; createdAt: string; edited: boolean };
type Thread = { issueNumber: number; locked: boolean; comments: Comment[] };
type Snapshot = { syncedAt: string; books: Record<string, Thread> };
type Env = { COMMENTS_CACHE: KVNamespace; GITHUB_TOKEN?: string };
type GitHubIssue = { number: number; title: string; locked: boolean; pull_request?: unknown };
type GitHubComment = {
  id: number; issue_url: string; user: { login: string } | null; body?: string | null; body_text?: string | null;
  created_at: string; updated_at: string; minimized?: unknown;
};

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(syncSnapshot(env));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/comments\/([^/]+)\/?$/u);
    if (!match) return json({ error: 'not_found' }, 404);
    let bookId: string;
    try { bookId = decodeURIComponent(match[1]); } catch { return json({ error: 'invalid_book_id' }, 400); }
    if (!isBookId(bookId)) return json({ error: 'invalid_book_id' }, 400);

    try {
      const raw = await env.COMMENTS_CACHE.get(CACHE_KEY);
      if (!raw || raw.length > MAX_UPSTREAM_RESPONSE_BYTES * 10) return json({ error: 'unavailable' }, 503);
      const snapshot = JSON.parse(raw) as Snapshot;
      const synced = Date.parse(snapshot.syncedAt);
      if (!Number.isFinite(synced) || Date.now() - synced > MAX_CACHE_AGE_MS || Date.now() < synced || !snapshot.books || typeof snapshot.books !== 'object') {
        return json({ error: 'unavailable' }, 503);
      }
      const thread = snapshot.books[bookId];
      return json({
        bookId,
        issueNumber: thread?.issueNumber ?? null,
        locked: thread?.locked ?? false,
        count: thread?.comments.length ?? 0,
        comments: thread?.comments ?? [],
        syncedAt: snapshot.syncedAt,
      }, 200, { 'Cache-Control': 'public, max-age=30' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  },
};

async function syncSnapshot(env: Env): Promise<void> {
  const headers = new Headers({ Accept: 'application/vnd.github.text+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'yuuko-library-comments-worker' });
  if (env.GITHUB_TOKEN) headers.set('Authorization', `Bearer ${env.GITHUB_TOKEN}`);
  const threads: Record<string, Thread> = Object.create(null) as Record<string, Thread>;
  const issueByUrl = new Map<string, string>();
  let issueCount = 0;
  let commentCount = 0;
  let requestCount = 0;
  const fetchPage = <T>(path: string): Promise<T[]> => {
    requestCount++;
    if (requestCount > MAX_UPSTREAM_REQUESTS) throw new Error('upstream request limit exceeded');
    return githubPage<T>(path, headers);
  };

  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const issues = await fetchPage<GitHubIssue>(`/repos/${COMMENTS_REPOSITORY}/issues?state=all&per_page=100&page=${page}`);
    for (const issue of issues) {
      if (!validIssue(issue)) throw new Error('invalid issue data');
      if (issue.pull_request !== undefined) continue;
      const bookId = exactBookId(issue.title);
      if (!bookId) continue;
      issueCount++;
      if (issueCount > MAX_MATCHED_ISSUES || Object.hasOwn(threads, bookId)) throw new Error('ambiguous issue data');
      const issueUrl = `${GITHUB_API}/repos/${COMMENTS_REPOSITORY}/issues/${issue.number}`;
      issueByUrl.set(issueUrl, bookId);
      threads[bookId] = { issueNumber: issue.number, locked: issue.locked, comments: [] };
    }
    if (issues.length < 100) break;
    if (page === MAX_ISSUE_PAGES) throw new Error('issue pagination limit exceeded');
  }

  const seenCommentIds = new Set<number>();
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const items = await fetchPage<GitHubComment>(`/repos/${COMMENTS_REPOSITORY}/issues/comments?per_page=100&page=${page}`);
    for (const item of items) {
      if (!validComment(item)) throw new Error('invalid comment data');
      if (seenCommentIds.has(item.id)) throw new Error('duplicate comment');
      seenCommentIds.add(item.id);
      const bookId = issueByUrl.get(item.issue_url);
      if (!bookId || isMinimized(item.minimized)) continue;
      const thread = threads[bookId];
      const body = item.body_text ?? item.body;
      if (body === null) continue;
      thread.comments.push({ id: item.id, author: item.user.login, body, createdAt: item.created_at, edited: item.updated_at !== item.created_at });
      commentCount++;
      if (commentCount > MAX_COMMENTS) throw new Error('comment limit exceeded');
    }
    if (items.length < 100) break;
    if (page === MAX_COMMENT_PAGES) throw new Error('comment pagination limit exceeded');
  }

  const snapshot: Snapshot = { syncedAt: new Date().toISOString(), books: threads };
  const serialized = JSON.stringify(snapshot);
  if (serialized.length > MAX_UPSTREAM_RESPONSE_BYTES * 10) throw new Error('snapshot size limit exceeded');
  await env.COMMENTS_CACHE.put(CACHE_KEY, serialized);
}

async function githubPage<T>(path: string, headers: Headers): Promise<T[]> {
  const response = await fetch(`${GITHUB_API}${path}`, { headers, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
  const contentType = response.headers.get('content-type') ?? '';
  const declaredSize = Number(response.headers.get('content-length'));
  if (!contentType.includes('application/json') || (Number.isFinite(declaredSize) && declaredSize > MAX_UPSTREAM_RESPONSE_BYTES)) throw new Error('invalid GitHub response');
  const text = await response.text();
  if (text.length > MAX_UPSTREAM_RESPONSE_BYTES) throw new Error('GitHub response too large');
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error('invalid GitHub response shape');
  return value as T[];
}

function exactBookId(title: string): string | null {
  const match = title.match(/^book:([A-Za-z0-9-]+)$/u);
  if (!match) return null;
  return isBookId(match[1]) && title === commentIssueTerm(match[1]) ? match[1] : null;
}

function isBookId(id: string): boolean {
  if (/^\d{13}$/u.test(id)) return isIsbn13(id);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) && id.length <= 200;
}

function validIssue(value: GitHubIssue): boolean {
  return Number.isSafeInteger(value?.number) && value.number > 0 && typeof value.title === 'string' && typeof value.locked === 'boolean';
}
function validComment(value: GitHubComment): boolean {
  return Number.isSafeInteger(value?.id) && value.id > 0 && validIssueUrl(value.issue_url) && typeof value.user?.login === 'string' &&
    (value.body === undefined || typeof value.body === 'string' || value.body === null) &&
    (value.body_text === undefined || typeof value.body_text === 'string' || value.body_text === null) &&
    (typeof value.body === 'string' || typeof value.body_text === 'string' || (value.body === null && value.body_text === null)) &&
    isIsoDate(value.created_at) && isIsoDate(value.updated_at);
}
function validIssueUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === GITHUB_API && url.pathname.startsWith(`/repos/${COMMENTS_REPOSITORY}/issues/`) && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/u.test(url.pathname) && !url.search && !url.hash;
  } catch { return false; }
}
function isMinimized(value: unknown): boolean { return value !== undefined && value !== null && value !== false; }
function isIsoDate(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
function json(value: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...extra } });
}
