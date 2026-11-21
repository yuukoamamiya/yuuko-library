import { ToolError } from '../errors.ts';

export class CliError extends ToolError {
  constructor(message: string, exitCode = 2, options: { code?: string; retryable?: boolean; cause?: unknown } = {}) {
    super(message, { code: options.code ?? 'book', exitCode, retryable: options.retryable, cause: options.cause });
    this.name = 'CliError';
  }
}
