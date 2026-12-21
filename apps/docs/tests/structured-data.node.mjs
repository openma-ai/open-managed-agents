import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildPageStructuredData,
  DOCS_SITE_URL,
  LICENSE_URL,
  OG_IMAGE_URL,
  ORGANIZATION_ID,
  REPO_URL,
  serializeJsonLd,
  WEBSITE_ID,
} from '../src/structured-data.mjs';

const DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/content/docs');

function collectAllDocs(dir, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectAllDocs(path.join(dir, entry.name), rel));
    } else if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) {
      files.push(rel);
    }
  }
  return files.sort();
}

function parseFrontmatter(content) {
  const match = /^---\n([\s\S]*?)\n---/u.exec(content);
  if (!match) return { title: '', description: '' };
  const fm = match[1];
  const titleMatch = /^title:\s*(.+)$/mu.exec(fm);
  const descMatch = /^description:\s*(?:>-\s*\n((?:  .*\n?)+)|(.+))$/mu.exec(fm);
  const stripQuotes = (value) => value.trim().replace(/^["']|["']$/gu, '');
  const title = titleMatch ? stripQuotes(titleMatch[1]) : '';
  const description = descMatch
    ? stripQuotes(
        descMatch[1]
          ? descMatch[1].replace(/^  /gmu, '').replace(/\n/gu, ' ')
          : descMatch[2],
      )
    : '';
  return { title, description };
}

test('docs homepages emit SoftwareSourceCode JSON-LD for English and zh-CN', () => {
  const en = buildPageStructuredData({
    id: '',
    pathname: '/',
    site: DOCS_SITE_URL,
    head: [{ tag: 'link', attrs: { rel: 'canonical', href: 'https://docs.openma.ai/' } }],
    title: 'OpenMA — Open-source, self-hosted Claude Managed Agents & OpenAI Agents API',
    description: 'Open-source, self-hosted Claude Managed Agents and OpenAI Agents API platform.',
    lang: 'en',
  });

  assert.equal(en['@context'], 'https://schema.org');
  assert.equal(en['@type'], 'SoftwareSourceCode');
  assert.equal(en.url, 'https://docs.openma.ai/');
  assert.equal(en.inLanguage, 'en');
  assert.equal(en.codeRepository, REPO_URL);
  assert.equal(en.license, LICENSE_URL);
  assert.deepEqual(en.author, { '@id': ORGANIZATION_ID });
  assert.deepEqual(en.publisher, { '@id': ORGANIZATION_ID });
  assert.deepEqual(en.isPartOf, { '@id': WEBSITE_ID });
  assert.deepEqual(en.mainEntityOfPage, {
    '@type': 'WebPage',
    '@id': 'https://docs.openma.ai/',
  });

  const zh = buildPageStructuredData({
    id: 'zh-cn',
    pathname: '/zh-cn/',
    site: DOCS_SITE_URL,
    head: [{ tag: 'link', attrs: { rel: 'canonical', href: 'https://docs.openma.ai/zh-cn/' } }],
    title: 'OpenMA — 开源、可自托管的 Claude Managed Agents 与 OpenAI Agents API 平台',
    description: '开源、可自托管的 Claude Managed Agents 与 OpenAI Agents API 平台。',
    lang: 'zh-CN',
  });

  assert.equal(zh['@type'], 'SoftwareSourceCode');
  assert.equal(zh.url, 'https://docs.openma.ai/zh-cn/');
  assert.equal(zh.inLanguage, 'zh-CN');
});

test('guide and reference pages emit TechArticle JSON-LD with canonical URL, language, and organization refs', () => {
  const updated = new Date('2026-12-20T00:00:00.000Z');
  const article = buildPageStructuredData({
    id: 'quickstart',
    pathname: '/quickstart/',
    site: DOCS_SITE_URL,
    head: [{ tag: 'link', attrs: { rel: 'canonical', href: 'https://docs.openma.ai/quickstart/' } }],
    title: 'Quickstart',
    description: 'Run your first OpenMA agent session in five minutes.',
    lang: 'en',
    lastUpdated: updated,
  });

  assert.equal(article['@type'], 'TechArticle');
  assert.equal(article.headline, 'Quickstart');
  assert.equal(article.description, 'Run your first OpenMA agent session in five minutes.');
  assert.equal(article.url, 'https://docs.openma.ai/quickstart/');
  assert.deepEqual(article.mainEntityOfPage, {
    '@type': 'WebPage',
    '@id': 'https://docs.openma.ai/quickstart/',
  });
  assert.equal(article.inLanguage, 'en');
  assert.deepEqual(article.author, { '@id': ORGANIZATION_ID });
  assert.deepEqual(article.publisher, { '@id': ORGANIZATION_ID });
  assert.deepEqual(article.isPartOf, { '@id': WEBSITE_ID });
  assert.equal(article.image, OG_IMAGE_URL);
  assert.equal(article.dateModified, updated.toISOString());

  const zhGuide = buildPageStructuredData({
    id: 'zh-cn/self-host/deploy',
    pathname: '/zh-cn/self-host/deploy/',
    site: DOCS_SITE_URL,
    title: '部署到 Cloudflare',
    description: '使用 pnpm setup:cloudflare 自托管部署 OpenMA。',
    lang: 'zh-CN',
  });

  assert.equal(zhGuide['@type'], 'TechArticle');
  assert.equal(zhGuide.url, 'https://docs.openma.ai/zh-cn/self-host/deploy/');
  assert.equal(zhGuide.inLanguage, 'zh-CN');
  assert.equal('dateModified' in zhGuide, false);
});

test('404 route omits per-page structured data and serializer escapes script-breaking tags', () => {
  assert.equal(buildPageStructuredData({ id: '404', pathname: '/404' }), null);
  assert.equal(buildPageStructuredData({ pathname: '/404.html' }), null);

  const raw = serializeJsonLd({ headline: 'Safe </script><script>alert(1)</script>' });
  assert.equal(raw.includes('</script>'), false);
  assert.deepEqual(JSON.parse(raw), { headline: 'Safe </script><script>alert(1)</script>' });
});

test('all docs pages have descriptive frontmatter and no stale production openma.dev links', () => {
  const files = collectAllDocs(DOCS_DIR);
  assert.ok(files.length > 0);

  for (const rel of files) {
    const content = fs.readFileSync(path.join(DOCS_DIR, rel), 'utf8');
    const { title, description } = parseFrontmatter(content);
    const isZh = rel.startsWith('zh-cn/');

    assert.ok(title.length > 0, `${rel}: missing title`);
    assert.ok(
      description.length >= (isZh ? 35 : 90),
      `${rel}: description too short (${description.length} chars): ${description}`,
    );

    const openmaDevMatches = content.match(/[a-z0-9.-]*openma\.dev/gu) ?? [];
    for (const host of openmaDevMatches) {
      const allowed = host.endsWith('.staging.openma.dev') || host === 'matter.openma.dev';
      assert.ok(allowed, `${rel}: unexpected production openma.dev reference "${host}"`);
    }
  }
});
