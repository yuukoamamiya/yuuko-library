import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import { ToolError } from '../errors.ts';
import { fetchWithRetry } from '../net.ts';
export type CloudflareFetch = typeof fetch;
export function readWranglerToken(root: string, run: typeof spawnSync = spawnSync) {
  const result = run(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'auth', 'token', '--json'],
    { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }) as SpawnSyncReturns<string>;
  if (result.error) throw new ToolError(`无法执行 Wrangler：${result.error.message}`, { code: 'pages.auth' });
  if (result.status !== 0) throw new ToolError('请先完成 Wrangler 登录', { code: 'pages.auth' });
  try { const token = JSON.parse(result.stdout).token; if (typeof token !== 'string' || !token) throw new Error(); return token; }
  catch { throw new ToolError('Wrangler 凭据不可用，输出已隐藏', { code: 'pages.auth' }); }
}
export async function requestCloudflare<T>(endpoint: string, token: string, options: { method?: string; payload?: unknown; fetcher?: CloudflareFetch; apiToken?: string } = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const readOnly = method.toUpperCase() === 'GET';
  let response: Response;
  try {
    response = await fetchWithRetry(`https://api.cloudflare.com/client/v4/${endpoint}`, {
      method, headers: { Authorization: `Bearer ${options.apiToken ?? token}`, 'Content-Type': 'application/json' },
      ...(options.payload === undefined ? {} : { body: JSON.stringify(options.payload) }), timeoutMs: 30000, redirect: 'error',
      retries: readOnly ? 3 : 0, fetcher: options.fetcher,
    });
  } catch {
    if (readOnly) throw new ToolError('Cloudflare API 请求失败', { code: 'cloudflare.request' });
    throw new ToolError('Cloudflare 写操作结果未知；先查询远端状态，确认后再决定是否重试', { code: 'cloudflare.write.uncertain' });
  }
  let data: any; try { data = await response.json(); } catch {
    if (!readOnly) throw new ToolError(`Cloudflare API HTTP ${response.status}，写操作响应无效且结果未知；先查询远端状态再决定是否重试`, { code: 'cloudflare.write.uncertain' });
    throw new ToolError(`Cloudflare API HTTP ${response.status}，响应无效`, { code: 'cloudflare.response' });
  }
  if (!response.ok || !data.success) {
    const uncertainWrite = !readOnly && response.status >= 500;
    const message = `Cloudflare API HTTP ${response.status}，错误码 ${data.errors?.map((error: { code: number }) => error.code).join(',') ?? 'unknown'}`;
    throw new ToolError(uncertainWrite ? `${message}；写操作结果未知，先查询远端状态再决定是否重试` : message,
      { code: uncertainWrite ? 'cloudflare.write.uncertain' : 'cloudflare.api', retryable: readOnly && response.status === 429 });
  }
  return data.result as T;
}
