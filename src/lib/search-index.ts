import type { SearchEntry } from './search';

export async function loadSearchIndex(fetcher: typeof fetch = fetch, timeoutMs = 8_000): Promise<SearchEntry[]> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error('搜索索引加载超时'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([(async () => {
      const response = await fetcher('/search-index.json', { signal: controller.signal });
      if (!response.ok) throw new Error('索引加载失败');
      const index = await response.json() as SearchEntry[];
      if (!Array.isArray(index)) throw new Error('索引格式无效');
      return index;
    })(), expired]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
