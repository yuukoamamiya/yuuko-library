import { isBookId } from '../../src/lib/book-id.ts';
import { commentIssueTerm, COMMENTS_REPOSITORY } from '../../src/lib/comments.ts';
import { parseChange, type Change } from './changes.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const prefix = commentIssueTerm('');
const issueActions = new Set(['opened', 'deleted', 'transferred', 'locked', 'unlocked', 'reopened', 'closed']);
const commentActions = new Set(['created', 'edited', 'deleted']);

export function issueBookId(title: unknown): string | null {
  if (typeof title !== 'string' || !title.startsWith(prefix)) return null;
  const id = title.slice(prefix.length);
  return isBookId(id) ? id : null;
}

type Payload = {
  repository?: { full_name?: unknown; private?: unknown };
  action?: string;
  issue?: { title?: unknown; pull_request?: unknown };
  comment?: unknown;
  changes?: { title?: { from?: unknown } };
};

function relevant(event: string | null, data: Payload): boolean {
  if (!data.issue || data.issue.pull_request !== undefined || typeof data.action !== 'string') return false;
  const book = issueBookId(data.issue.title);
  if (event === 'issue_comment') return Boolean(book) && commentActions.has(data.action);
  if (event !== 'issues') return false;
  if (data.action === 'edited') {
    // Renaming away from a book must also remove the previous association.
    const old = data.changes?.title?.from;
    return typeof old === 'string' && Boolean(book || issueBookId(old));
  }
  return Boolean(book) && issueActions.has(data.action);
}

async function readBody(request: Request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Only extract changes after verifying the exact request bytes and repository. */
export async function webhook(request: Request, secret: string | undefined, enqueue: (id: string, change: Change) => void): Promise<Response> {
  const reply = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', Allow: 'POST' } });
  if (request.method !== 'POST') return reply(405);
  if (!secret?.trim()) return reply(503);
  const signature = request.headers.get('x-hub-signature-256')?.match(/^sha256=([0-9a-f]{64})$/i);
  if (!signature) return reply(401);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
  const bytes = await readBody(request).catch(() => undefined);
  if (bytes === undefined) return reply(400);
  if (!bytes) return reply(413);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const mac = Uint8Array.from(signature[1].match(/../g)!, hex => parseInt(hex, 16));
  if (!await crypto.subtle.verify('HMAC', key, mac, bytes)) return reply(401);

  let payload: Payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return reply(400); }
  if (payload?.repository?.full_name !== COMMENTS_REPOSITORY || payload.repository.private === true) return reply(403);
  const event = request.headers.get('x-github-event');
  // A signed repository ping initializes the cache on setup without a public test comment.
  if (event !== 'ping' && !relevant(event, payload)) return reply(204);

  // Delivery headers aren't signed. Fingerprint the authenticated body, without persisting it or its signature.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const change = event === 'ping' ? 'ping' : parseChange(event, issueBookId(payload.issue?.title), payload.action, payload.issue, payload.comment);
  enqueue(Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''), change);
  return reply(event === 'ping' ? 200 : 202);
}
