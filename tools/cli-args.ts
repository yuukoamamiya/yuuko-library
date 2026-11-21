import { ToolError } from './errors.ts';

/** Every tool accepts exactly one positional subcommand. */
export function assertSingleCommand(positionals: string[], missing = '缺少子命令；运行 --help 查看帮助'): string {
  const command = positionals[0];
  if (!command) throw new ToolError(missing, { code: 'cli.missing-command' });
  if (positionals.length !== 1) throw new ToolError('只允许一个子命令', { code: 'cli.extra-command' });
  return command;
}

export function parsePort(value: string | undefined, fallback = 4321, min = 1024, max = 65535): number {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < min || port > max) {
    throw new ToolError(`port 必须在 ${min}–${max} 之间`, { code: 'cli.invalid-port' });
  }
  return port;
}
