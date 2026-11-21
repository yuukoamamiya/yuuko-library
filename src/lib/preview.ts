import { existsSync } from 'node:fs';
import path from 'node:path';

const cache = new Map<string, boolean>();

/** True when the catalog marks the current root as a local preview (catalog/preview.json exists). */
export function isPreviewRoot(root = process.env.BOOK_SITE_ROOT ?? process.cwd()): boolean {
  const cached = cache.get(root);
  if (cached !== undefined) return cached;
  const preview = existsSync(path.join(root, 'catalog/preview.json'));
  cache.set(root, preview);
  return preview;
}
