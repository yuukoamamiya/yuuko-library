const DEFAULT_RETRY_STATUS = [429, 500, 502, 503, 504];
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);

export interface FetchWithRetryOptions extends Omit<RequestInit, 'signal'> {
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  retryOn?: number[];
  signal?: AbortSignal | null;
  /** Injected fetch for tests and shared mocks. */
  fetcher?: typeof fetch;
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}

const pause = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

function retryableByError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return false;
  const name = (error as { name?: string })?.name;
  if (name === 'TimeoutError') return true;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code && RETRYABLE_CODES.has(code)) return true;
  // Undici wraps connection faults in a TypeError ("fetch failed").
  return error instanceof TypeError;
}

/**
 * Fetch with bounded exponential backoff and jitter. Status codes listed in
 * `retryOn` and transport/timeout failures are retried; caller aborts are not.
 */
export async function fetchWithRetry(input: string | URL | Request, options: FetchWithRetryOptions = {}): Promise<Response> {
  const {
    timeoutMs = 30000, retries = 3, backoffMs = 500, retryOn = DEFAULT_RETRY_STATUS,
    fetcher = fetch, random = Math.random, wait = pause, signal: callerSignal, ...init
  } = options;
  const budget = Math.max(0, retries);
  let lastError: unknown;

  for (let attempt = 0; attempt <= budget; attempt++) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      const response = await fetcher(input, { ...init, signal });
      if (attempt < budget && retryOn.includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        lastError = new Error(`HTTP ${response.status}`);
      } else {
        return response;
      }
    } catch (error) {
      lastError = error;
      if (!retryableByError(error, callerSignal) || attempt >= budget) throw error;
    }
    await wait(Math.round(backoffMs * 2 ** attempt + random() * 100));
  }

  throw lastError instanceof Error ? lastError : new Error('请求失败');
}
