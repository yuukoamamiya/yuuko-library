import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const siteRoot = path.dirname(fileURLToPath(import.meta.url));
const { siteUrl } = JSON.parse(await readFile(path.join(siteRoot, 'site.config.json'), 'utf8'));

const COVER_WIDTHS = [
  { width: 180, quality: 78 },
  { width: 360, quality: 82 },
  { width: 540, quality: 80 },
];
const AVIF_QUALITY = 50;
const variantName = (name, width, extension) => name.replace(/\.[^.]+$/u, `-${width}.${extension}`);

async function catalogCovers(siteRoot) {
  const directory = path.join(siteRoot, 'catalog/books');
  const covers = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const book = JSON.parse(await readFile(path.join(directory, entry.name), 'utf8'));
    if (typeof book.cover === 'string' && book.cover.startsWith('/covers/')) covers.push(book.cover.slice(1));
  }
  return covers;
}

async function catalogLastmods(root) {
  const lastmods = new Map();
  let entries;
  try { entries = await readdir(path.join(root, 'catalog/books'), { withFileTypes: true }); }
  catch { return lastmods; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const book = JSON.parse(await readFile(path.join(root, 'catalog/books', entry.name), 'utf8'));
    const lastmod = book.updatedAt ?? book.publishedAt;
    if (typeof book.id === 'string' && typeof lastmod === 'string') lastmods.set(`/books/${book.id}/`, lastmod);
  }
  return lastmods;
}

const bookLastmods = await catalogLastmods(siteRoot);

const coverVariants = {
  name: 'cover-variants',
  hooks: {
    'astro:build:done': async ({ dir, logger }) => {
      const dist = fileURLToPath(dir);
      let covers;
      try { covers = await catalogCovers(path.join(dist, '..')); } catch { return; }
      let generated = 0;
      for (const relative of covers) {
        const source = path.join(dist, relative);
        for (const { width, quality } of COVER_WIDTHS) {
          const webp = path.join(dist, variantName(relative, width, 'webp'));
          await mkdir(path.dirname(webp), { recursive: true });
          await sharp(source).resize({ width }).webp({ quality }).toFile(webp);
          const avif = path.join(dist, variantName(relative, width, 'avif'));
          await sharp(source).resize({ width }).avif({ quality: AVIF_QUALITY, effort: 4 }).toFile(avif);
          generated += 2;
        }
      }
      logger.info(`generated ${generated} cover variants`);
    },
  },
};

export default defineConfig({
  site: siteUrl,
  output: 'static',
  trailingSlash: 'always',
  server: { host: '127.0.0.1', port: 4321 },
  integrations: [
    sitemap({
      filter: (page) => {
        const pathname = new URL(page).pathname;
        return pathname !== '/rss.xml' && pathname !== '/rss.xml/' && pathname !== '/search-index.json' && pathname !== '/search-index.json/';
      },
      serialize: (item) => {
        const lastmod = bookLastmods.get(new URL(item.url).pathname);
        if (lastmod) item.lastmod = new Date(lastmod);
        return item;
      },
    }),
    coverVariants,
  ],
});
