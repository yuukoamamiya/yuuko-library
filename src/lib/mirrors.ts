import type { DownloadMirror } from './book';
import { baiduProvider } from './baidu';

export interface MirrorProvider {
  id: string;
  label: string;
  validate(mirror: DownloadMirror, expectedSha256: string): void;
}

export const MIRROR_PROVIDERS: Record<string, MirrorProvider> = { baidu: baiduProvider };

export function validateMirror(mirror: DownloadMirror, expectedSha256: string): void {
  const provider = mirror && typeof mirror.provider === 'string' && Object.hasOwn(MIRROR_PROVIDERS, mirror.provider)
    ? MIRROR_PROVIDERS[mirror.provider]
    : undefined;
  if (!provider) throw new Error(`未知下载镜像 provider：${mirror?.provider ?? 'unknown'}`);
  let url: URL;
  try { url = new URL(mirror.url); } catch { throw new Error('下载镜像链接无效'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('下载镜像链接必须使用不含凭据的 HTTPS 地址');
  }
  provider.validate(mirror, expectedSha256);
}

export function mirrorLabel(provider: string): string {
  return Object.hasOwn(MIRROR_PROVIDERS, provider) ? MIRROR_PROVIDERS[provider].label : provider;
}

export function mirrorList(mirrors: Record<string, DownloadMirror>): DownloadMirror[] {
  return Object.keys(mirrors).sort().map(provider => mirrors[provider]);
}
