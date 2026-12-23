import { COMMENTS_REPOSITORY } from '../../src/lib/comments.ts';
import { isIsoDate, isEtag, utf8Length, type Snapshot } from './snapshot.ts';

export const GITHUB_API = 'https://api.github.com';
const MAX_UPSTREAM_REQUESTS = 100;
const MAX_UPSTREAM_RESPONSE_BYTES = 2_000_000;
const PAGE_SIZE = 100;

type Resource = 'issues' | 'comments';
type Page = { items: unknown[]; more: boolean; etag?: string };
export class SyncError extends Error {}

export async function githubLists(token?: string, etags?: Snapshot['etags']) {
  let requests = 0;
  async function fetchPage(resource: Resource, page: number, validator?: string): Promise<Page | null> {
    if (++requests > MAX_UPSTREAM_REQUESTS) throw new SyncError('upstream request limit exceeded');
    const headers = new Headers({
      Accept: 'application/vnd.github.text+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'yuuko-library-comments-worker',
    });
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (validator) headers.set('If-None-Match', validator);
    const path = resource === 'issues' ? 'issues?state=all&' : 'issues/comments?';
    const url = `${GITHUB_API}/repos/${COMMENTS_REPOSITORY}/${path}per_page=${PAGE_SIZE}&page=${page}`;
    const context = `GitHub ${resource} page ${page}`;
    // Workers supports manual redirects. Reject 3xx below without forwarding credentials.
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), redirect: 'manual' })
      .catch(() => { throw new SyncError(`${context} request failed`); });
    const next = /\brel\s*=\s*"?next\b/iu.test(response.headers.get('link') ?? '');
    const etag = response.headers.get('etag');
    if (response.status === 304 && validator) {
      if (next || (etag !== null && etag !== validator)) return fetchPage(resource, page);
      return null;
    }
    if (response.status !== 200) {
      // Report only the numeric rate-limit headers. Never log the request, credentials or response body.
      const limits = ['x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after'].flatMap(name => {
        const value = response.headers.get(name);
        return value && /^\d{1,12}$/u.test(value) ? [`${name}=${value}`] : [];
      });
      await response.body?.cancel().catch(() => undefined);
      throw new SyncError([`${context} returned ${response.status}`, ...limits].join(' '));
    }
    if (!response.headers.get('content-type')?.includes('application/json') ||
      Number(response.headers.get('content-length')) > MAX_UPSTREAM_RESPONSE_BYTES) throw new SyncError(`${context} invalid response`);
    const text = await response.text().catch(() => { throw new SyncError(`${context} read failed`); });
    if (utf8Length(text) > MAX_UPSTREAM_RESPONSE_BYTES) throw new SyncError(`${context} response too large`);
    let items: unknown;
    try { items = JSON.parse(text); } catch { throw new SyncError(`${context} invalid JSON`); }
    if (!Array.isArray(items) || items.length > PAGE_SIZE) throw new SyncError(`${context} invalid response shape`);
    return { items, more: next || items.length === PAGE_SIZE, etag: isEtag(etag) ? etag : undefined };
  }

  async function* pages(resource: Resource, first: Page) {
    let current = first;
    for (let page = 2; ; page++) {
      yield* current.items;
      if (!current.more) return;
      const next = await fetchPage(resource, page);
      if (!next) throw new SyncError('unexpected 304');
      current = next;
    }
  }

  const issues = await fetchPage('issues', 1, etags?.issues);
  const comments = await fetchPage('comments', 1, etags?.comments);
  if (!issues && !comments) return null;
  // A changed title can attach previously ignored comments to a book. Rebuild
  // from both full lists on any change; a first-page ETag never covers later pages.
  const issuePage = issues ?? await fetchPage('issues', 1);
  const commentPage = comments ?? await fetchPage('comments', 1);
  if (!issuePage || !commentPage) throw new SyncError('unexpected 304');
  return {
    issues: pages('issues', issuePage),
    comments: pages('comments', commentPage),
    etags: !issuePage.more && !commentPage.more && issuePage.etag && commentPage.etag
      ? { issues: issuePage.etag, comments: commentPage.etag } : undefined,
  };
}

type GitHubIssue = { number: number; title: string; locked: boolean; pull_request?: unknown };
type GitHubComment = {
  id: number; issue_url: string; user: { login: string }; body?: string | null; body_text?: string | null;
  created_at: string; updated_at: string; minimized?: unknown;
};

export function validIssue(input: unknown): input is GitHubIssue {
  const value = input as GitHubIssue;
  return Number.isSafeInteger(value?.number) && value.number > 0 && typeof value.title === 'string' && typeof value.locked === 'boolean';
}
export function validComment(input: unknown): input is GitHubComment {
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
export function isMinimized(value: unknown): boolean { return value !== undefined && value !== null && value !== false; }
