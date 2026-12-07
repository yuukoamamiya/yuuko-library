import type { Book, DownloadMirror } from '../../src/lib/book.ts';
import { checkBaiduShare } from './baidu-health.ts';

export type MirrorHealthResult = { status: 'passed' | 'unavailable' | 'unconfirmed' | 'not-configured'; reason?: string };
export type MirrorHealthCheck = (book: Book, mirror: DownloadMirror, request?: (url: URL, init: RequestInit) => Promise<Response>, timeout?: number) => Promise<MirrorHealthResult>;

export const MIRROR_HEALTH: Record<string, MirrorHealthCheck> = { baidu: checkBaiduShare };
