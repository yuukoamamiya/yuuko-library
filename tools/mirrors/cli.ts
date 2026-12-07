import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIRROR_CLI } from './registry.ts';
import { ToolError } from '../errors.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const usage = `网盘镜像入口
  npm run mirror -- status|prepare|publish|recover ... --provider baidu
  --provider 默认为 baidu；其余参数原样转发给对应 provider 的 CLI。
  运行 npm run mirror -- --help --provider baidu 查看百度 provider 的完整选项。`;

const argv = process.argv.slice(2);
const rest: string[] = [];
let provider = 'baidu';
let explicitProvider = false;
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index];
  if (arg === '--provider') { provider = argv[++index] ?? ''; explicitProvider = true; continue; }
  if (arg.startsWith('--provider=')) { provider = arg.slice('--provider='.length); explicitProvider = true; continue; }
  rest.push(arg);
}

const providerCli = Object.prototype.hasOwnProperty.call(MIRROR_CLI, provider) ? MIRROR_CLI[provider as keyof typeof MIRROR_CLI] : null;
if (!providerCli) {
  console.error(new ToolError(`未知镜像 provider：${provider || '(空)'}；已注册：${Object.keys(MIRROR_CLI).join('、')}`).message);
  process.exitCode = 1;
} else if (!rest.length) {
  console.log(usage);
  process.exitCode = 1;
} else if (!explicitProvider && rest.length === 1 && rest[0] === '--help') {
  console.log(usage);
} else {
  const result = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, providerCli), ...rest], { stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.error ? 1 : (result.status ?? 1);
}
