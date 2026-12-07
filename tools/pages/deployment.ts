import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomically } from '../atomic.ts';
import { readWranglerToken, requestCloudflare } from './cloudflare-api.ts';
import type { Release } from './release.ts';
import { withFileLock } from '../locks.ts';
import { ToolError } from '../errors.ts';
import { CLOUDFLARE_ACCOUNT_RE, PAGES_PROJECT_RE } from '../site-config.ts';

export async function readOptional(file: string) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export async function writeState(file: string, value: unknown) {
  await writeFileAtomically(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}
export function projectStateDir(root: string, project: string) {
  if (!PAGES_PROJECT_RE.test(project)) throw new ToolError('Pages 项目名无效', { code: 'pages.config' });
  return path.join(root, '.local/pages', project);
}
export async function withProjectLock<T>(root: string, project: string, run: () => Promise<T>): Promise<T> {
  const file = path.join(projectStateDir(root, project), 'publish.lock');
  try { return await withFileLock(file, run); }
  catch (error) {
    if (error instanceof ToolError && error.code === 'lock.held') {
      throw new ToolError('Pages 项目已锁定；先检查锁中 PID 对应进程，进程终止后才可手动清除锁', { code: 'pages.locked', retryable: true });
    }
    throw error;
  }
}
export interface RemoteDeployment { id: string; status: string; url: string; branch: string; message: string }
export function matchingDeployments(release: Release, records: RemoteDeployment[]) {
  return records.filter(item => item.branch === release.branch && item.message === `Publish ${release.id}`);
}
export function deploymentDecision(previous: { status: string } | null, remote: RemoteDeployment[], retry: boolean) {
  if (remote.some(item => item.status === 'success') || previous?.status === 'published') return 'verify';
  if (remote.some(item => !['failure', 'canceled', 'cancelled'].includes(item.status))) throw new ToolError('远端部署仍在进行或状态未知，停止重复部署', { code: 'pages.deploy.unknown' });
  if (previous || remote.length) {
    if (!remote.length) throw new ToolError('已有提交记录但远端尚未定位；运行 status 并核对 Pages 控制台，禁止盲目重试', { code: 'pages.deploy.missing' });
    if (!retry) throw new ToolError('远端已确认失败；复查 status 后使用 deploy --retry 显式重试', { code: 'pages.deploy.failed' });
  }
  return 'deploy';
}
export async function remoteDeployments(root: string, account: string, project: string,
  deps: { token?: string; fetcher?: typeof fetch; matchReleaseId?: string; stopBeforeIso?: string } = {}): Promise<RemoteDeployment[]> {
  if (!CLOUDFLARE_ACCOUNT_RE.test(account) || !PAGES_PROJECT_RE.test(project)) throw new ToolError('Cloudflare 目标配置无效', { code: 'pages.config' });
  const token = deps.token ?? readWranglerToken(root);
  const records: RemoteDeployment[] = [];
  const stopBeforeMs = deps.stopBeforeIso ? Date.parse(deps.stopBeforeIso) : Number.NaN;
  const targetMessage = deps.matchReleaseId ? `Publish ${deps.matchReleaseId}` : null;
  for (let page = 1; page <= 1000; page++) {
    const pageRecords = await requestCloudflare<any[]>(`accounts/${account}/pages/projects/${project}/deployments?page=${page}&per_page=25`, token,
      { fetcher: deps.fetcher });
    if (!Array.isArray(pageRecords)) throw new ToolError('Cloudflare 部署列表响应格式无效', { code: 'cloudflare.response' });
    const mapped = pageRecords.map((item: any) => ({ id: item.id, url: item.url, status: item.latest_stage?.status ?? 'unknown',
      branch: item.deployment_trigger?.metadata?.branch ?? '', message: item.deployment_trigger?.metadata?.commit_message ?? '' }));
    records.push(...mapped);
    if (targetMessage && mapped.some(item => item.message === targetMessage)) break;
    if (Number.isFinite(stopBeforeMs) && pageRecords.length > 0) {
      const times = pageRecords.map((item: any) => Date.parse(item.created_on ?? '')).filter(Number.isFinite);
      if (times.length === pageRecords.length && Math.max(...times) < stopBeforeMs) break;
    }
    if (pageRecords.length < 25) break;
  }
  return records;
}
