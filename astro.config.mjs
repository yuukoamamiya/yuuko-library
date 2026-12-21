import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { AVIF_QUALITY, COVER_WIDTHS, coverVariantName } from './src/lib/cover-variants.ts';

const siteRoot = path.dirname(fileURLToPath(import.meta.url));
const { siteUrl } = JSON.parse(await readFile(path.join(siteRoot, 'site.config.json'), 'utf8'));
const COVER_CONCURRENCY = Math.min(8, os.cpus().length || 1);

/** Read catalog/books once; both the sitemap lastmods and the cover hook share this scan. */
let catalogScan;
const scanCatalog = () => catalogScan ??= readCatalogBooks(siteRoot);

async function readCatalogBooks(root) {
  const directory = path.join(root, 'catalog/books');
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const books = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    books.push(JSON.parse(await readFile(path.join(directory, entry.name), 'utf8')));
  }
  return books;
}

let lastmodScan;
const bookLastmods = () => lastmodScan ??= buildLastmods();

async function buildLastmods() {
  const lastmods = new Map();
  for (const book of await scanCatalog()) {
    const lastmod = book.updatedAt ?? book.publishedAt;
    if (typeof book.id === 'string' && typeof lastmod === 'string') lastmods.set(`/books/${book.id}/`, lastmod);
  }
  return lastmods;
}

async function catalogCovers() {
  return (await scanCatalog())
    .filter(book => typeof book.cover === 'string' && book.cover.startsWith('/covers/'))
    .map(book => book.cover.slice(1));
}

const coverVariants = {
  name: 'cover-variants',
  hooks: {
    'astro:build:done': async ({ dir, logger }) => {
      const dist = fileURLToPath(dir);
      const cacheDir = path.join(process.cwd(), 'node_modules/.cache/book-share-covers');
      const covers = await catalogCovers();
      let generated = 0;
      let cachedHits = 0;
      let cursor = 0;

      const processCover = async (relative) => {
        const source = path.join(dist, relative);
        const sourceInfo = await stat(source).catch(() => null);
        if (!sourceInfo) throw new Error(`cover source missing: ${relative}`);
        const outputs = COVER_WIDTHS.flatMap(({ width, quality }) => [
          { file: path.join(dist, coverVariantName(relative, width, 'webp')), width, format: 'webp', quality },
          { file: path.join(dist, coverVariantName(relative, width, 'avif')), width, format: 'avif', quality: AVIF_QUALITY },
        ]);
        await mkdir(path.dirname(outputs[0].file), { recursive: true });
        await mkdir(cacheDir, { recursive: true });
        const hashMatch = /^([a-f0-9]{64})\./u.exec(path.basename(relative));
        const sha = hashMatch?.[1] ?? null;

        const missing = [];
        for (const output of outputs) {
          const target = await stat(output.file).catch(() => null);
          if (target && target.mtimeMs >= sourceInfo.mtimeMs) continue;
          if (sha) {
            const cacheFile = path.join(cacheDir, `${sha}-${output.width}-q${output.quality}.${output.format}`);
            const cached = await stat(cacheFile).catch(() => null);
            if (cached && cached.size > 0) {
              await copyFile(cacheFile, output.file);
              cachedHits += 1;
              continue;
            }
          }
          missing.push(output);
        }
        if (missing.length === 0) return;
        const bytes = await readFile(source);
        const base = sharp(bytes);
        for (const output of missing) {
          const image = base.clone().resize({ width: output.width, withoutEnlargement: true });
          const encoded = output.format === 'webp'
            ? image.webp({ quality: output.quality })
            : image.avif({ quality: output.quality, effort: 4 });
          if (sha) {
            const cacheFile = path.join(cacheDir, `${sha}-${output.width}-q${output.quality}.${output.format}`);
            const temp = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
            try {
              await encoded.toFile(temp);
              await rename(temp, cacheFile).catch(async error => {
                if (error.code !== 'EEXIST') throw error;
              });
              await copyFile(cacheFile, output.file);
            } finally {
              await rm(temp, { force: true }).catch(() => undefined);
            }
          } else {
            await encoded.toFile(output.file);
          }
          generated += 1;
        }
      };

      const worker = async () => {
        for (;;) {
          const index = cursor++;
          if (index >= covers.length) return;
          await processCover(covers[index]);
        }
      };
      await Promise.all(Array.from({ length: Math.min(COVER_CONCURRENCY, covers.length) }, worker));
      logger.info(`generated ${generated} cover variants (${cachedHits} cached)`);
    },
  },
};

export default defineConfig({
  site: siteUrl,
  output: 'static',
  trailingSlash: 'always',
  // Keep scripts external to satisfy the same-origin script-src in public/_headers.
  vite: { build: { assetsInlineLimit: (file) => file.endsWith('.js') ? false : undefined } },
  server: { host: '127.0.0.1', port: 4321 },
  integrations: [
    sitemap({
      filter: (page) => {
        const pathname = new URL(page).pathname;
        return pathname !== '/rss.xml' && pathname !== '/rss.xml/'
          && pathname !== '/search-index.json' && pathname !== '/search-index.json/'
          && pathname !== '/llms.txt' && pathname !== '/llms.txt/';
      },
      serialize: async (item) => {
        const lastmod = (await bookLastmods()).get(new URL(item.url).pathname);
        if (lastmod) item.lastmod = new Date(lastmod);
        return item;
      },
    }),
    coverVariants,
  ],
});
