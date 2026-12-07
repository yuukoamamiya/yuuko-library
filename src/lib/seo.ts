import type { Book } from './book';
import { isIsbn13 } from './isbn';
import { bookPath } from './paths';

/** A minimal site description for JSON-LD; kept separate from site.ts so tests need no config. */
export interface SeoSite { url: string; title: string; description: string }
export interface SeoLink { name: string; url: string }

export interface BookJsonLdOptions {
  site: SeoSite;
  /** Author page links aligned with `book.authors`; `null` leaves that author unlinked. */
  authorLinks?: (SeoLink | null)[];
  /** Category labels used as `genre`. */
  genres?: string[];
  /** Cover path or absolute URL. */
  image?: string | null;
}

export interface CollectionPageJsonLdOptions {
  url: string;
  name: string;
  description: string;
  items: SeoLink[];
  about?: Record<string, unknown>;
}

type JsonLd = Record<string, unknown>;

const absolute = (site: SeoSite, value: string) => new URL(value, site.url).href;

export const truncateText = (value: string, limit: number): string => Array.from(value).slice(0, limit).join('');

/**
 * Serialize JSON-LD for a `<script>` block. `JSON.stringify` alone would keep `</script>`
 * intact, so escape the characters that can break out of the tag (and the JS line separators).
 */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function buildWebsiteJsonLd(site: SeoSite): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${site.url}/#website`,
    name: site.title,
    description: site.description,
    inLanguage: 'zh-CN',
    url: absolute(site, '/'),
    publisher: { '@id': `${site.url}/#organization` },
  };
}

export function buildOrganizationJsonLd(site: SeoSite): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${site.url}/#organization`,
    name: site.title,
    url: absolute(site, '/'),
    logo: { '@type': 'ImageObject', url: absolute(site, '/og.png') },
  };
}

export function buildBookJsonLd(book: Book, options: BookJsonLdOptions): JsonLd {
  const { site } = options;
  const url = absolute(site, bookPath(book.id));
  const authors = book.authors.map((name, index) => {
    const link = options.authorLinks?.[index];
    if (!link) return { '@type': 'Person', name };
    const authorUrl = absolute(site, link.url);
    return { '@type': 'Person', '@id': `${authorUrl}#person`, name, url: authorUrl };
  });
  const genres = [...new Set(options.genres ?? [])];
  const keywords = book.subjects.join(', ');
  return {
    '@context': 'https://schema.org',
    '@type': 'Book',
    '@id': `${url}#book`,
    name: book.title,
    author: authors,
    description: book.description || book.title,
    inLanguage: 'zh-CN',
    bookFormat: 'https://schema.org/EBook',
    url,
    ...(options.image ? { image: absolute(site, options.image) } : {}),
    ...(book.publishedAt ? { datePublished: book.publishedAt } : {}),
    ...((book.updatedAt ?? book.publishedAt) ? { dateModified: book.updatedAt ?? book.publishedAt } : {}),
    ...(genres.length > 0 ? { genre: genres } : {}),
    ...(keywords ? { keywords } : {}),
    ...(isIsbn13(book.id) ? { isbn: book.id } : {}),
  };
}

export function buildBreadcrumbJsonLd(site: SeoSite, items: SeoLink[]): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: absolute(site, item.url),
    })),
  };
}

export function buildCollectionPageJsonLd(site: SeoSite, options: CollectionPageJsonLdOptions): JsonLd {
  const url = absolute(site, options.url);
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${url}#collection`,
    url,
    name: options.name,
    description: options.description,
    inLanguage: 'zh-CN',
    isPartOf: { '@id': `${site.url}/#website` },
    ...(options.about ? { about: options.about } : {}),
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: options.items.length,
      itemListElement: options.items.map((item, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: item.name,
        url: absolute(site, item.url),
      })),
    },
  };
}

export function buildAboutPageJsonLd(site: SeoSite, url: string, description: string): JsonLd {
  const pageUrl = absolute(site, url);
  return {
    '@context': 'https://schema.org',
    '@type': 'AboutPage',
    '@id': `${pageUrl}#about`,
    url: pageUrl,
    name: `关于${site.title}`,
    description,
    inLanguage: 'zh-CN',
    isPartOf: { '@id': `${site.url}/#website` },
    mainEntity: { '@type': 'Organization', '@id': `${site.url}/#organization` },
  };
}
