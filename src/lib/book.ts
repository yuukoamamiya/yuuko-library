import { isBookId } from './book-id.ts';
import { validateCategories } from './categories.ts';

export { BOOK_ID_RE, MAX_BOOK_ID } from './book-id.ts';

export interface MirrorArchive { filename: string; sha256: string; bytes: number; password: string }

export interface DownloadMirror {
  provider: string;
  url: string;
  code: string;
  fileSha256: string;
  verifiedAt: string;
  archive?: MirrorArchive;
  meta?: Record<string, string | null>;
}

export interface BookChange { date: string; note: string }

export interface Book {
  schemaVersion: 1; id: string; title: string; authors: string[]; description: string;
  subjects: string[]; categories: string[]; cover: string | null;
  edition: { kind: 'ai-translation'; model: string; proofreader?: string } | { kind: 'transcription'; model: null };
  changelog?: BookChange[];
  file: { sha256: string; bytes: number; filename: string };
  downloads: { r2Key: string; r2Url: string | null; mirrors: Record<string, DownloadMirror> };
  publishedAt: string | null; updatedAt: string | null;
}

export const SHA256_HEX = /^[a-f\d]{64}$/iu;
export const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
export const ISO_Z_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

const object = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown) => typeof v === 'string';
const nullableString = (v: unknown) => v === null || string(v);
const providerKey = /^[a-z0-9][a-z0-9-]*$/u;
const validHttpsUrl = (v: unknown) => {
  if (!string(v)) return false;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
};
const COVER_PATH_RE = /^\/covers\/[a-z0-9-]+\/[a-f0-9]{64}\.(?:jpe?g|png|gif|webp)$/iu;
function validDate(v: unknown) {
  if (v === undefined || v === null) return true;
  if (string(v) && /^\d{4}-\d{2}-\d{2}$/u.test(v)) {
    const date = new Date(`${v}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v;
  }
  if (!string(v) || !ISO_Z_TIMESTAMP.test(v)) return false;
  const date = new Date(v);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === v.slice(0, 19);
}
const validTimestamp = (v: unknown) => string(v) && ISO_TIMESTAMP.test(v) && Number.isFinite(Date.parse(v));
const validMeta = (v: unknown) => object(v) && Object.values(v).every(item => item === null || string(item));

function invalid(field: string): never {
  throw new Error(`书目字段无效：${field}`);
}

function validateArchive(value: unknown) {
  if (!object(value)) invalid('downloads.mirrors.archive');
  if (!string(value.filename) || value.filename.length === 0) invalid('downloads.mirrors.archive.filename');
  if (!string(value.sha256) || !SHA256_HEX.test(value.sha256)) invalid('downloads.mirrors.archive.sha256');
  if (!Number.isSafeInteger(value.bytes) || (value.bytes as number) <= 0) invalid('downloads.mirrors.archive.bytes');
  if (!string(value.password)) invalid('downloads.mirrors.archive.password');
}

/**
 * Validate the fields the site renders. Renderers may trust an already validated `Book` as-is;
 * writers must call this again at the write boundary. Date re-validation is kept here because
 * `publishedAt`/`updatedAt` drive ordering and sorting.
 */
export function validateBookCore(value: unknown): asserts value is Book {
  if (!object(value)) invalid('book');
  if (value.schemaVersion !== 1) invalid('schemaVersion');
  if (!isBookId(value.id)) invalid('id');
  if (!string(value.title)) invalid('title');
  if (!Array.isArray(value.authors) || !value.authors.every(string)) invalid('authors');
  if (!string(value.description)) invalid('description');
  if (!Array.isArray(value.subjects) || !value.subjects.every(string)) invalid('subjects');
  if (!nullableString(value.cover) || (value.cover !== null && !COVER_PATH_RE.test(value.cover))) invalid('cover');
  if (!object(value.edition)) invalid('edition');
  if (!string(value.edition.kind)) invalid('edition.kind');
  if (value.edition.kind === 'ai-translation') {
    if (!string(value.edition.model) || value.edition.model.length === 0) invalid('edition.model');
    const { proofreader } = value.edition;
    if (proofreader !== undefined && (!string(proofreader) || !proofreader.trim())) invalid('edition.proofreader');
  } else if (value.edition.kind === 'transcription') {
    if (value.edition.model !== null) invalid('edition.model');
    if (value.edition.proofreader !== undefined) invalid('edition.proofreader');
  } else invalid('edition.kind');
  if (value.changelog !== undefined) {
    if (!Array.isArray(value.changelog)) invalid('changelog');
    for (const entry of value.changelog) {
      if (!object(entry) || !string(entry.date) || entry.date.length !== 10 || !validDate(entry.date)) invalid('changelog.date');
      if (!string(entry.note) || !entry.note.trim()) invalid('changelog.note');
    }
  }
  if (!object(value.file)) invalid('file');
  if (!string(value.file.sha256) || !SHA256_HEX.test(value.file.sha256)) invalid('file.sha256');
  if (!Number.isSafeInteger(value.file.bytes) || (value.file.bytes as number) <= 0) invalid('file.bytes');
  if (!string(value.file.filename)) invalid('file.filename');
  if (!object(value.downloads)) invalid('downloads');
  if (!string(value.downloads.r2Key)) invalid('downloads.r2Key');
  if (!nullableString(value.downloads.r2Url) || (value.downloads.r2Url !== null && !validHttpsUrl(value.downloads.r2Url))) invalid('downloads.r2Url');
  if (!object(value.downloads.mirrors)) invalid('downloads.mirrors');
  if (!validDate(value.publishedAt)) invalid('publishedAt');
  if (!validDate(value.updatedAt)) invalid('updatedAt');
  for (const [provider, mirror] of Object.entries(value.downloads.mirrors)) {
    if (!providerKey.test(provider) || !object(mirror) || mirror.provider !== provider
      || !string(mirror.url) || !string(mirror.code) || !string(mirror.fileSha256) || !SHA256_HEX.test(mirror.fileSha256)
      || !validTimestamp(mirror.verifiedAt)) throw new Error(`书目下载镜像无效：${provider}`);
    if (mirror.archive !== undefined) validateArchive(mirror.archive);
    if (mirror.meta !== undefined && !validMeta(mirror.meta)) throw new Error(`书目下载镜像 meta 无效：${provider}`);
  }
  validateCategories(value.categories);
}
