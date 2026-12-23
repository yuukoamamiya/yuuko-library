import { COMMENTS_REPOSITORY } from '../../src/lib/comments.ts';
import { GITHUB_API, isMinimized, validComment, validIssue } from './github.ts';
import { isIsoDate, validSnapshot, type Snapshot, type Thread } from './snapshot.ts';

type Entry = Thread['comments'][number];
type Update = { book: string; number: number; locked: boolean; count: number; time: number } & (
  { action: 'opened' | 'locked' | 'unlocked' } |
  { action: 'created' | 'edited' | 'deleted'; entry: Entry }
);
export type Change = 'ping' | 'refresh' | Update;

// Only keep the fields used by the public snapshot, never a whole webhook payload.
export function parseChange(event: string | null, book: string | null, action: string | undefined,
  issue: unknown, comment: unknown): Change {
  if (!book || !validIssue(issue) || !('comments' in issue) || typeof issue.comments !== 'number' ||
    !Number.isSafeInteger(issue.comments) || issue.comments < 0) return 'refresh';
  const base = { book, number: issue.number, locked: issue.locked, count: issue.comments };
  const changed = 'updated_at' in issue && isIsoDate(issue.updated_at) ? Date.parse(issue.updated_at) : null;

  if (event === 'issues' && comment === undefined && changed !== null &&
    (action === 'opened' || action === 'locked' || action === 'unlocked')) {
    if (action !== 'opened' && issue.locked !== (action === 'locked')) return 'refresh';
    return { ...base, action, time: changed };
  }
  if (event !== 'issue_comment' || (action !== 'created' && action !== 'edited' && action !== 'deleted') ||
    !validComment(comment) || comment.issue_url !== `${GITHUB_API}/repos/${COMMENTS_REPOSITORY}/issues/${issue.number}`) return 'refresh';
  const time = action === 'deleted' ? changed : Date.parse(comment.updated_at);
  if (time === null || time < Date.parse(comment.created_at)) return 'refresh';
  const hidden = action === 'deleted' || isMinimized(comment.minimized);
  const body = hidden ? '' : comment.body;
  if (typeof body !== 'string') return 'refresh';
  return {
    ...base, action: hidden ? 'deleted' : action, time,
    entry: { id: comment.id, author: comment.user.login, body,
      createdAt: comment.created_at, edited: comment.updated_at !== comment.created_at },
  };
}

// Copy affected threads only. An uncertain event discards the whole batch before API reconciliation.
export function applyChanges(previous: Snapshot, changes: Change[]): Snapshot | null {
  const books = { ...previous.books };
  const now = Date.now();
  let last = Math.floor(Date.parse(previous.syncedAt) / 1000) * 1000;
  for (const change of changes) {
    if (typeof change === 'string' || change.time < last || change.time > now || previous.conflicts?.includes(change.book)) return null;
    last = change.time;
    const { book, number, locked, count } = change;
    const thread = Object.hasOwn(books, book) ? books[book] : undefined;
    if (thread && thread.issueNumber !== number) return null;
    if (change.action === 'opened') {
      if (thread || count !== 0) return null;
    } else if (!thread && change.action !== 'created') return null;

    const comments = thread ? [...thread.comments] : [];
    if ('entry' in change) {
      if (thread && thread.locked !== locked) return null;
      const { entry } = change;
      const index = comments.findIndex(item => item.id === entry.id);
      if (change.action === 'created') {
        if (index !== -1) return null;
        comments.push(entry);
      } else {
        if (index === -1 || comments[index].createdAt !== entry.createdAt || comments[index].author !== entry.author) return null;
        if (change.action === 'deleted') comments.splice(index, 1);
        else comments[index] = entry;
      }
    }
    if (comments.length !== count) return null;
    books[book] = { issueNumber: number, locked, comments };
  }
  // A partial update invalidates both ETags and must never extend the 24h reconciliation deadline.
  const result = { books, conflicts: previous.conflicts, fullSyncAt: previous.fullSyncAt ?? previous.syncedAt,
    syncedAt: new Date(now).toISOString() };
  return validSnapshot(result) ? result : null;
}
