import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertCatalogSyncable, assertDeployable, makeRelease, makeSiteRelease, readRelease, releaseDir, syncCatalog } from './release.ts';
import { siteUrl, verifyRelease } from './verify.ts';
import { readPagesConfig } from './config.ts';
import { PlanError } from '../book/plan.ts';
import { deploymentDecision, matchingDeployments, projectStateDir, readOptional, remoteDeployments, withProjectLock, writeState } from './deployment.ts';
import { buildSite } from '../astro-build.ts';
import { assertSingleCommand } from '../cli-args.ts';
import { ToolError, exitCodeOf } from '../errors.ts';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    plan: { type: 'string' }, report: { type: 'string' }, release: { type: 'string' }, url: { type: 'string' }, help: { type: 'boolean' },
    'site-only': { type: 'boolean' },
    retry: { type: 'boolean' },
  } });
  if (values.help || !positionals.length) { console.log('Pages CLI:\n  prepare --plan PLAN --report UPLOAD_REPORT\n  prepare --site-only\n  status --release RELEASE\n  deploy --release RELEASE [--retry]\n  verify --release RELEASE --url HTTPS_URL\nprepare 仅生成本地正式构建；status 只读查询；deploy 会发布网站；verify 通过后同步正式书目。'); return; }
  const command = assertSingleCommand(positionals);
  const config = await readPagesConfig(root);
  if (command !== 'prepare' && (values.plan || values.report || values['site-only'])) throw new ToolError('本命令不接受 prepare 参数', { code: 'pages.cli' });
  if (command !== 'deploy' && values.retry) throw new ToolError('--retry 仅用于 deploy', { code: 'pages.cli' });
  if (command === 'prepare') {
    if (values.release || values.url) throw new ToolError('prepare 不接受 release 或 url', { code: 'pages.cli' });
    if (values['site-only'] && (values.plan || values.report)) throw new ToolError('--site-only 不能与 --plan 或 --report 混用', { code: 'pages.cli' });
    if (!values['site-only'] && (!values.plan || !values.report)) throw new ToolError('需要 --plan 和 --report，或 --site-only', { code: 'pages.cli' });
    let release;
    try {
      release = values['site-only'] ? await makeSiteRelease(root, site => buildSite(site, root))
        : await makeRelease(root, values.plan!, path.resolve(values.report!), site => buildSite(site, root));
    } catch (error) {
      if (error instanceof PlanError) throw new ToolError(error.message, { code: 'pages.plan', cause: error });
      throw error;
    }
    console.log(JSON.stringify({ status: 'ready', releaseId: release.id, books: release.catalog.length, changedBooks: release.books.length, digest: release.digest,
      dist: path.join(releaseDir(root, release.id), 'site/dist') }, null, 2)); return;
  }
  if (!values.release || !['deploy', 'verify', 'status'].includes(command)) throw new ToolError('需要有效的命令与 --release', { code: 'pages.cli' });
  const release = await readRelease(root, values.release);
  const dir = releaseDir(root, release.id);
  if (release.project !== config.pagesProject || release.branch !== config.productionBranch) throw new ToolError('部署目标改变，请重新准备发布', { code: 'pages.config' });
  const accountId = config.cloudflareAccountId;
  const stateFile = path.join(dir, 'deployment.json');
  const activeFile = path.join(projectStateDir(root, release.project), 'active.json');
  if (command === 'status') {
    const stopBeforeIso = new Date(Date.parse(release.createdAt) - 3_600_000).toISOString();
    const remote = matchingDeployments(release, await remoteDeployments(root, accountId, release.project, { matchReleaseId: release.id, stopBeforeIso }));
    console.log(JSON.stringify({ releaseId: release.id, local: await readOptional(stateFile), active: await readOptional(activeFile), remote,
      next: remote.some(item => item.status === 'success') ? '运行 verify 核对线上并恢复本地同步' : '核对远端状态；未确定结果时禁止重试' }, null, 2));
    return;
  }
  if (command === 'deploy') assertDeployable(release, root);
  await withProjectLock(root, release.project, async () => {
    if (command === 'deploy') {
      await assertCatalogSyncable(root, release);
      const active = await readOptional(activeFile);
      if (active && active.releaseId !== release.id) throw new ToolError(`项目仍有未完成发布 ${active.releaseId}；先运行该发布的 status 和 verify`, { code: 'pages.deploy.pending' });
      const stopBeforeIso = new Date(Date.parse(release.createdAt) - 3_600_000).toISOString();
      const remote = matchingDeployments(release, await remoteDeployments(root, accountId, release.project, { matchReleaseId: release.id, stopBeforeIso }));
      if (deploymentDecision(await readOptional(stateFile), remote, values.retry ?? false) === 'verify') {
        console.log(JSON.stringify({ status: 'already-submitted', releaseId: release.id, next: '运行 verify；未重复部署' })); return;
      }
      const submitting = { status: 'submitting', releaseId: release.id, startedAt: new Date().toISOString() };
      await writeState(activeFile, submitting);
      await writeState(stateFile, submitting);
      const result = spawnSync(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'pages', 'deploy', path.join(dir, 'site/dist'),
        '--project-name', release.project, '--branch', release.branch, '--commit-dirty=true', '--commit-message', `Publish ${release.id}`],
        { cwd: root, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_SEND_METRICS: 'false' }, stdio: 'inherit' });
      const state = { status: result.status === 0 ? 'submitted' : 'uncertain', exitCode: result.status,
        signal: result.signal ?? null, ...(result.error ? { error: result.error.message } : {}),
        releaseId: release.id, project: release.project, finishedAt: new Date().toISOString() };
      await writeState(stateFile, state);
      if (result.status !== 0) throw new ToolError('部署结果尚未确认；先核对 Pages 部署列表及线上 release.json，不要盲目重试', { code: 'pages.deploy.uncertain', retryable: true });
      console.log(JSON.stringify({ ...state, next: '运行 verify 核对线上发布标识并同步正式书目' }, null, 2)); return;
    }
    if (!values.url) throw new ToolError('verify 需要实际的 --url', { code: 'pages.cli' });
    const url = siteUrl(values.url);
    await verifyRelease(release, url);
    await syncCatalog(root, release);
    const result = { status: 'published', releaseId: release.id, url: url.origin, books: release.catalog.length, changedBooks: release.books.length,
      verifiedAt: new Date().toISOString(), localCatalogSynced: true };
    await writeState(stateFile, result);
    const active = await readOptional(activeFile);
    if (active?.releaseId === release.id) await unlink(activeFile);
    console.log(JSON.stringify(result, null, 2));
  });
}
main().catch(error => { console.error((error as Error).message); process.exitCode = exitCodeOf(error, 1); });
