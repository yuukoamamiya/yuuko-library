import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from './errors.ts';

/** The repository checkout that owns node_modules; the site itself may live in an isolated temp root. */
const TOOL_ROOT = fileURLToPath(new URL('../', import.meta.url));

export function buildSite(site: string, workspaceRoot = TOOL_ROOT): void {
  const result = spawnSync(process.execPath, [path.join(TOOL_ROOT, 'node_modules/astro/bin/astro.mjs'), 'build', '--root', site], {
    cwd: workspaceRoot,
    env: { ...process.env, BOOK_SITE_ROOT: site, ASTRO_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 2, 2],
  });
  if (result.error || result.status !== 0) {
    throw new ToolError(`构建失败：${result.error?.message ?? result.status}`, { code: 'build.failed' });
  }
}
