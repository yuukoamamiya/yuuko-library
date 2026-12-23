import { isBookId } from '../../src/lib/book-id.ts';
import { commentIssueTerm, COMMENTS_REPOSITORY } from '../../src/lib/comments.ts';
import { GITHUB_API, githubLists, SyncError } from './github.ts';
import { isIsoDate, MAX_MATCHED_ISSUES, MAX_SNAPSHOT_BYTES, parseSnapshot, utf8Length, type Snapshot, type Thread } from './snapshot.ts';

const CACHE_KEY = 'comments:v1';
export type WorkerEnv = {
  COMMENTS_CACHE: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> };
  GITHUB_TOKEN?: string;
};
type ScheduledEventLike = { cron?: string };
type ExecutionContextLike = { waitUntil(promise: Promise<unknown>): void };
type GitHubIssue = { number: number; title: string; locked: boolean; pull_request?: unknown };
type GitHubComment = {
  id: number; issue_url: string; user: { login: string }; body?: string | null; body_text?: string | null;
  created_at: string; updated_at: string; minimized?: unknown;
};

export default {
  async scheduled(_event: ScheduledEventLike, env: WorkerEnv, ctx: ExecutionContextLike): Promise<void> {
    ctx.waitUntil(syncSnapshot(env).catch(error => {
      // Native errors can quote response bodies, headers or credentials.
      const failure = error instanceof SyncError ? error : new SyncError('unexpected synchronization error');
      console.error('comments sync failed', failure.message);
      throw failure;
    }));
  },
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/comments\/([^/]+)\/?$/u);
    if (!match) return json({ error: 'not_found' }, 404);
    let bookId: string;
    try { bookId = decodeURIComponent(match[1]); } catch { return json({ error: 'invalid_book_id' }, 400); }
    if (!isBookId(bookId)) return json({ error: 'invalid_book_id' }, 400);

    try {
      const snapshot = parseSnapshot(await env.COMMENTS_CACHE.get(CACHE_KEY));
      if (!snapshot || snapshot.conflicts?.includes(bookId)) return json({ error: 'unavailable' }, 503);
      const thread = Object.hasOwn(snapshot.books, bookId) ? snapshot.books[bookId] : undefined;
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

async function syncSnapshot(env: WorkerEnv): Promise<void> {
  const raw = await env.COMMENTS_CACHE.get(CACHE_KEY).catch(() => { throw new SyncError('KV read failed'); });
  const previous = parseSnapshot(raw);
  if (raw !== null && !previous) console.warn('comments snapshot invalid or expired, rebuilding');
  const lists = await githubLists(env.GITHUB_TOKEN, previous?.etags);
  let snapshot: Snapshot;
  if (lists) {
    const { books, conflicts } = await collectThreads(lists);
    snapshot = { books, conflicts, etags: lists.etags, syncedAt: new Date().toISOString() };
  } else {
    if (!previous?.etags) throw new SyncError('missing cached snapshot for 304');
    snapshot = { ...previous, syncedAt: new Date().toISOString() };
  }

  const serialized = JSON.stringify(snapshot);
  if (utf8Length(serialized) > MAX_SNAPSHOT_BYTES) throw new SyncError('snapshot size limit exceeded');
  await env.COMMENTS_CACHE.put(CACHE_KEY, serialized).catch(() => { throw new SyncError('KV write failed'); });
}

async function collectThreads(lists: { issues: AsyncIterable<unknown>; comments: AsyncIterable<unknown> }) {
  const books: Record<string, Thread> = Object.create(null);
  const conflicts = new Set<string>();
  const seenIssues = new Set<number>();
  let issueCount = 0;
  for await (const issue of lists.issues) {
    if (!validIssue(issue) || seenIssues.has(issue.number)) throw new SyncError('invalid or duplicate GitHub issue');
    seenIssues.add(issue.number);
    if (issue.pull_request !== undefined) continue;
    const bookId = exactBookId(issue.title);
    if (!bookId) continue;
    if (++issueCount > MAX_MATCHED_ISSUES) throw new SyncError('matched issue limit exceeded');
    if (conflicts.has(bookId)) continue;
    if (Object.hasOwn(books, bookId)) {
      console.warn('comments issue conflict', { bookId, issues: [books[bookId].issueNumber, issue.number] });
      conflicts.add(bookId);
      delete books[bookId];
      continue;
    }
    books[bookId] = { issueNumber: issue.number, locked: issue.locked, comments: [] };
  }

  const issueByUrl = new Map(Object.values(books).map(thread =>
    [`${GITHUB_API}/repos/${COMMENTS_REPOSITORY}/issues/${thread.issueNumber}`, thread]));
  const seenCommentIds = new Set<number>();
  for await (const item of lists.comments) {
    if (!validComment(item) || seenCommentIds.has(item.id)) throw new SyncError('invalid or duplicate GitHub comment');
    seenCommentIds.add(item.id);
    const thread = issueByUrl.get(item.issue_url);
    if (!thread || isMinimized(item.minimized)) continue;
    const body = typeof item.body_text === 'string' ? item.body_text : item.body;
    if (body === null) continue;
    if (typeof body !== 'string') throw new SyncError('missing comment body');
    thread.comments.push({ id: item.id, author: item.user.login, body, createdAt: item.created_at, edited: item.updated_at !== item.created_at });
  }
  return { books, conflicts: conflicts.size ? [...conflicts] : undefined };
}

function exactBookId(title: string): string | null {
  const prefix = commentIssueTerm('');
  const id = title.slice(prefix.length);
  return title.startsWith(prefix) && isBookId(id) ? id : null;
}

function validIssue(input: unknown): input is GitHubIssue {
  const value = input as GitHubIssue;
  return Number.isSafeInteger(value?.number) && value.number > 0 && typeof value.title === 'string' && typeof value.locked === 'boolean';
}
function validComment(input: unknown): input is GitHubComment {
  const value = input as GitHubComment;
  return Number.isSafeInteger(value?.id) && value.id > 0 && validIssueUrl(value.issue_url) && typeof value.user?.login === 'string' && value.user.login.trim().length > 0 &&
    (value.body === undefined || typeof value.body === 'string' || value.body === null) &&
    (value.body_text === undefined || typeof value.body_text === 'string' || value.body_text === null) &&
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
function json(value: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...extra } });
}
