import { ToolError } from './errors.ts';

export type PagesConfig = {
  siteUrl: string;
  cloudflareAccountId: string;
  pagesProject: string;
  cloudflareZone: string;
  productionBranch: string;
};

/** Accept only bare HTTPS origins: no credentials, port, path, query or fragment. */
export function assertHttpsOrigin(value: unknown, label: string): URL {
  if (typeof value !== 'string' || value.length === 0) throw new ToolError(`请配置合法的 ${label}`, { code: 'config.missing' });
  let url: URL;
  try { url = new URL(value); } catch { throw new ToolError(`${label} 格式无效`, { code: 'config.invalid' }); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new ToolError(`${label} 必须为不带路径或凭据的 HTTPS 域名`, { code: 'config.invalid' });
  }
  return url;
}

export function validatePagesConfig(value: unknown): PagesConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolError('Cloudflare / Pages 目标配置无效', { code: 'config.invalid' });
  }

  const config = value as Partial<PagesConfig>;
  const required = [config.siteUrl, config.cloudflareAccountId, config.pagesProject, config.cloudflareZone, config.productionBranch];
  if (required.some(field => typeof field !== 'string' || field.length === 0)) {
    throw new ToolError('Cloudflare / Pages 配置中的 siteUrl、cloudflareAccountId、pagesProject、cloudflareZone 和 productionBranch 必须为非空字符串', { code: 'config.invalid' });
  }
  if (!/^[a-f0-9]{32}$/u.test(config.cloudflareAccountId!)
    || !/^[a-z0-9][a-z0-9-]{0,57}[a-z0-9]$/u.test(config.pagesProject!)
    || !/^[a-z0-9.-]+$/u.test(config.cloudflareZone!)
    || !/^[a-z0-9-]+$/u.test(config.productionBranch!)) {
    throw new ToolError('Cloudflare / Pages 目标配置无效；请检查 cloudflareAccountId、pagesProject、cloudflareZone 和 productionBranch', { code: 'config.invalid' });
  }

  let url: URL;
  try {
    url = new URL(config.siteUrl ?? '');
  } catch {
    throw new ToolError('siteUrl 与 cloudflareZone 配置无效', { code: 'config.invalid' });
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !url.hostname.endsWith(`.${config.cloudflareZone}`)) {
    throw new ToolError('siteUrl 与 cloudflareZone 配置无效', { code: 'config.invalid' });
  }

  return config as PagesConfig;
}
