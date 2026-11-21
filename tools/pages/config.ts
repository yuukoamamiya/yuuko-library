import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validatePagesConfig, type PagesConfig } from '../site-config.ts';

export { validatePagesConfig, type PagesConfig } from '../site-config.ts';

export async function readPagesConfig(root: string): Promise<PagesConfig> {
  const raw = await readFile(path.join(root, 'site.config.json'), 'utf8');
  return validatePagesConfig(JSON.parse(raw));
}
