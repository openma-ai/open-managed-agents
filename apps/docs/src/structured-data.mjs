// Per-page Schema.org JSON-LD helpers for Starlight docs pages.
//
// Global Organization + WebSite JSON-LD is emitted via `astro.config.mjs`
// `head[]`. This module builds the page-specific entity emitted by
// `src/components/Head.astro`:
//   - `SoftwareSourceCode` on the docs homepages (`/` and `/zh-cn/`)
//   - `TechArticle` on every guide and reference page
//   - `null` on error pages such as `/404`

export const DOCS_SITE_URL = 'https://docs.openma.ai';
export const ORGANIZATION_ID = 'https://openma.ai/#organization';
export const WEBSITE_ID = 'https://docs.openma.ai/#website';
export const OG_IMAGE_URL = 'https://docs.openma.ai/og-default.png';
export const REPO_URL = 'https://github.com/openma-ai/open-managed-agents';
export const LICENSE_URL = 'https://www.apache.org/licenses/LICENSE-2.0';

const HOME_IDS = new Set(['', 'index', 'zh-cn', 'zh-cn/index']);

/**
 * @typedef {{ tag: string; attrs?: Record<string, string | boolean | undefined>; content?: string }} HeadEntry
 * @typedef {{
 *   id?: string;
 *   pathname?: string;
 *   site?: string;
 *   head?: readonly HeadEntry[];
 *   title?: string;
 *   description?: string;
 *   lang?: string;
 *   lastUpdated?: Date | string;
 * }} PageStructuredDataInput
 */

/** @param {string | undefined} pathname */
function normalizePathname(pathname) {
  if (!pathname) return '/';
  const clean = pathname.split(/[?#]/u)[0] || '/';
  if (clean === '/') return '/';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

/** @param {{ id?: string; pathname?: string }} input */
export function isNotFoundPage({ id, pathname }) {
  if (id === '404') return true;
  const normalized = normalizePathname(pathname);
  return normalized === '/404/' || normalized === '/404.html/';
}

/** @param {{ id?: string; pathname?: string }} input */
export function isDocsHomepage({ id, pathname }) {
  if (typeof id === 'string' && HOME_IDS.has(id)) return true;
  const normalized = normalizePathname(pathname);
  return normalized === '/' || normalized === '/zh-cn/';
}

/** @param {{ head?: readonly HeadEntry[]; pathname?: string; site?: string }} input */
export function resolveCanonicalUrl({ head, pathname, site }) {
  if (Array.isArray(head)) {
    for (const item of head) {
      if (
        item?.tag === 'link' &&
        item.attrs?.rel === 'canonical' &&
        typeof item.attrs?.href === 'string' &&
        item.attrs.href.length > 0
      ) {
        return item.attrs.href;
      }
    }
  }
  const base = site || DOCS_SITE_URL;
  return new URL(normalizePathname(pathname), base).href;
}

/** @param {readonly HeadEntry[] | undefined} head */
function findMetaDescription(head) {
  if (!Array.isArray(head)) return undefined;
  for (const item of head) {
    if (
      item?.tag === 'meta' &&
      item.attrs?.name === 'description' &&
      typeof item.attrs?.content === 'string' &&
      item.attrs.content.trim().length > 0
    ) {
      return item.attrs.content.trim();
    }
  }
  return undefined;
}

/**
 * Build the per-page JSON-LD object for a Starlight route.
 * @param {PageStructuredDataInput} input
 * @returns {Record<string, unknown> | null}
 */
export function buildPageStructuredData(input) {
  const { id, pathname, site, head, title, description, lang, lastUpdated } = input;
  if (isNotFoundPage({ id, pathname })) return null;

  const canonicalUrl = resolveCanonicalUrl({ head, pathname, site });
  const inLanguage =
    lang || (normalizePathname(pathname).startsWith('/zh-cn/') ? 'zh-CN' : 'en');
  const resolvedDescription = description?.trim() || findMetaDescription(head);

  if (isDocsHomepage({ id, pathname })) {
    return {
      '@context': 'https://schema.org',
      '@type': 'SoftwareSourceCode',
      name: 'Open Managed Agents',
      alternateName: ['OpenMA', 'openma', 'open-managed-agents'],
      ...(resolvedDescription ? { description: resolvedDescription } : {}),
      url: canonicalUrl,
      mainEntityOfPage: {
        '@type': 'WebPage',
        '@id': canonicalUrl,
      },
      codeRepository: REPO_URL,
      programmingLanguage: 'TypeScript',
      runtimePlatform: ['Node.js', 'Docker', 'Cloudflare Workers'],
      license: LICENSE_URL,
      author: { '@id': ORGANIZATION_ID },
      publisher: { '@id': ORGANIZATION_ID },
      isPartOf: { '@id': WEBSITE_ID },
      inLanguage,
    };
  }

  let dateModified;
  if (lastUpdated instanceof Date && !Number.isNaN(lastUpdated.getTime())) {
    dateModified = lastUpdated.toISOString();
  } else if (typeof lastUpdated === 'string' && lastUpdated.trim().length > 0) {
    dateModified = lastUpdated.trim();
  }

  return {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: title?.trim() || 'Open Managed Agents Documentation',
    ...(resolvedDescription ? { description: resolvedDescription } : {}),
    url: canonicalUrl,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl,
    },
    inLanguage,
    author: { '@id': ORGANIZATION_ID },
    publisher: { '@id': ORGANIZATION_ID },
    isPartOf: { '@id': WEBSITE_ID },
    image: OG_IMAGE_URL,
    ...(dateModified ? { dateModified } : {}),
  };
}

/**
 * Serialize JSON-LD safely for embedding in a `<script type="application/ld+json">` tag.
 * @param {Record<string, unknown>} schema
 */
export function serializeJsonLd(schema) {
  return JSON.stringify(schema)
    .replace(/</gu, '\\u003c')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}
