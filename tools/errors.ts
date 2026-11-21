/** Shared error contract for every tool entry point. */
export interface ToolErrorOptions {
  code?: string;
  exitCode?: number;
  retryable?: boolean;
  cause?: unknown;
}

/**
 * Base class for expected tool failures. CLIs map `exitCode` to the process
 * status; `code` is a stable machine-readable reason and `retryable` states
 * whether the same operation may be attempted again without human review.
 */
export class ToolError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly retryable: boolean;

  constructor(message: string, options: ToolErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ToolError';
    this.code = options.code ?? 'tool';
    this.exitCode = options.exitCode ?? 1;
    this.retryable = options.retryable ?? false;
  }
}

export function exitCodeOf(error: unknown, fallback = 1): number {
  return error instanceof ToolError ? error.exitCode : fallback;
}

export function errorCodeOf(error: unknown, fallback = 'internal'): string {
  return error instanceof ToolError ? error.code : fallback;
}

export function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}
