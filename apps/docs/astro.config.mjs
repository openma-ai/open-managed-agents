import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mdx from '@astrojs/mdx';

// Brand fonts — Geist is bundled by custom.css; Source Serif 4 (display
// headings) and JetBrains Mono (code) are loaded via Starlight's head[] config rather
// than @import inside customCss so the CSS waterfall (custom.css → @import
// fonts.googleapis.com → fonts.gstatic.com) collapses into parallel
// requests. print-onload makes the stylesheet non-blocking; the
// <noscript> fallback keeps it working without JS. Same pattern web uses.
const FONT_HREF =
  'https://fonts.googleapis.com/css2?family=Source+Serif+4:wght@500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap';

// Default social card: public/og-default.png is a copy of
// apps/web/public/og-default.png (1200×630). Starlight already emits
// og:title/description/url and twitter:card; we add the image.
const OG_IMAGE = 'https://docs.openma.ai/og-default.png';

// Organization + WebSite JSON-LD. Organization fields match
// apps/web/src/lib/seo.ts organizationSchema() so both hosts describe
// the same entity; WebSite is the docs host itself.
const STRUCTURED_DATA = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': 'https://openma.ai/#organization',
      name: 'Open Managed Agents',
      url: 'https://openma.ai',
      logo: 'https://openma.ai/logo.png',
      sameAs: ['https://github.com/openma-ai/open-managed-agents'],
    },
    {
      '@type': 'WebSite',
      '@id': 'https://docs.openma.ai/#website',
      name: 'Open Managed Agents Docs',
      url: 'https://docs.openma.ai',
      publisher: { '@id': 'https://openma.ai/#organization' },
    },
  ],
};

export default defineConfig({
  site: 'https://docs.openma.ai',
  integrations: [
    starlight({
      title: 'openma',
      description: 'Open-source Claude Managed Agents alternative with OpenAI Agents API support. Self-host on Node + Docker or Cloudflare, or use hosted openma.ai.',
      // Root keeps the existing English URLs. `zh-cn` is Starlight's locale
      // directory; the language picker switches `/…` and `/zh-cn/…`.
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        'zh-cn': { label: '简体中文', lang: 'zh-CN' },
      },
      logo: {
        src: './src/assets/logo.svg',
        replacesTitle: true,
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/custom.css'],
      head: [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'preconnect',
            href: 'https://fonts.gstatic.com',
            crossorigin: '',
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: FONT_HREF,
            media: 'print',
            onload: "this.media='all'",
          },
        },
        {
          tag: 'noscript',
          content: `<link rel="stylesheet" href="${FONT_HREF}">`,
        },
        { tag: 'meta', attrs: { property: 'og:image', content: OG_IMAGE } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: OG_IMAGE } },
        {
          tag: 'script',
          attrs: { type: 'application/ld+json' },
          content: JSON.stringify(STRUCTURED_DATA),
        },
      ],
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/openma-ai/open-managed-agents',
        },
      ],
      editLink: {
        baseUrl:
          'https://github.com/openma-ai/open-managed-agents/edit/main/apps/docs/',
      },
      lastUpdated: true,
      pagination: true,
      sidebar: [
        {
          label: 'Get Started',
          items: [
            { label: 'Welcome', link: '/' },
            { label: 'Quickstart', slug: 'quickstart' },
            { label: 'Concepts', slug: 'concepts' },
            { label: 'Sandboxes', slug: 'sandboxes' },
            { label: 'CMA compatibility', slug: 'claude-managed-agents-compatibility' },
            {
              label: 'OpenMatter Super-agent',
              slug: 'ecosystem/openmatter-super-agent',
            },
          ],
        },
        {
          label: 'Use the Console',
          items: [
            { label: 'Getting Started', slug: 'console/getting-started' },
            {
              label: 'Connect Integrations',
              slug: 'console/integrations',
            },
          ],
        },
        {
          label: 'Build with the API',
          items: [
            { label: 'REST API', slug: 'build/api' },
            {
              label: 'Kimi Hosted Agents (Node preview)',
              translations: { 'zh-CN': 'Kimi Hosted Agents（Node 预览）' },
              slug: 'build/kimi-hosted-agents',
            },
            { label: 'CLI & SDK', slug: 'build/cli-sdk' },
            { label: 'Skills & Tools', slug: 'build/skills-and-tools' },
            { label: 'Browser Automation', slug: 'build/browser-automation' },
            { label: 'Vault & MCP', slug: 'build/vault-and-mcp' },
            { label: 'Custom Integrations', slug: 'build/integrations' },
            { label: 'Evals', slug: 'build/evals' },
          ],
        },
        {
          label: 'Self-host',
          items: [
            { label: 'Overview', slug: 'self-host/overview' },
            { label: 'Node + Docker (no Cloudflare)', slug: 'self-host/node-docker' },
            { label: 'Deploy on Fly.io', slug: 'self-host/fly' },
            { label: 'Deploy on Render', slug: 'self-host/render' },
            { label: 'Managed Runtime Host', slug: 'self-host/managed-runtime-host' },
            { label: 'Sandbox & persistence', slug: 'self-host/sandbox-persistence' },
            {
              label: 'Execution backend contract',
              translations: { 'zh-CN': '执行后端接入契约' },
              slug: 'self-host/sandbox-backend',
            },
            {
              label: 'Sandbox providers',
              collapsed: true,
              items: [
                { label: 'E2B', slug: 'self-host/sandbox/e2b' },
                { label: 'Daytona', slug: 'self-host/sandbox/daytona' },
                { label: 'Groundbox', slug: 'self-host/sandbox/groundbox' },
                { label: 'Modal', slug: 'self-host/sandbox/modal' },
                { label: 'Sprites', slug: 'self-host/sandbox/sprites' },
                { label: 'Vercel', slug: 'self-host/sandbox/vercel' },
                { label: 'Blaxel', slug: 'self-host/sandbox/blaxel' },
                { label: 'Cloudflare', slug: 'self-host/sandbox/cloudflare' },
                { label: 'Docker', slug: 'self-host/sandbox/docker' },
                { label: 'GKE', slug: 'self-host/sandbox/gke' },
              ],
            },
            { label: 'Deploy on Cloudflare', slug: 'self-host/deploy' },
            { label: 'OAuth Apps', slug: 'self-host/oauth-apps' },
            { label: 'Operations', slug: 'self-host/operations' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Configuration', slug: 'reference/configuration' },
            { label: 'API Endpoints', slug: 'reference/api' },
            { label: 'Glossary', slug: 'reference/glossary' },
          ],
        },
        {
          label: 'Contribute',
          items: [
            { label: 'Contributing', slug: 'contribute' },
            { label: 'State Machines', slug: 'contribute/state-machines' },
            { label: 'Recovery & Idempotency', slug: 'contribute/recovery-and-idempotency' },
          ],
        },
        {
          // Guides on the marketing site. External links, so the ↗ glyph
          // applies here too (see the Console entry below).
          label: 'Guides',
          collapsed: true,
          items: [
            { label: '↗ What is Claude Managed Agents?', link: 'https://openma.ai/what-is-claude-managed-agents/' },
            { label: '↗ Claude Managed Agents alternatives', link: 'https://openma.ai/claude-managed-agents-alternative/' },
            { label: '↗ Self-hosted AI agents', link: 'https://openma.ai/self-hosted-ai-agents/' },
            { label: '↗ Open-source managed agents', link: 'https://openma.ai/open-source-managed-agents/' },
          ],
        },
        {
          // ↗ glyph in label is load-bearing: Starlight 0.38.4 doesn't
          // paint an external-link affordance on sidebar entries, so
          // without this prefix the Console link looks identical to
          // internal docs links.
          label: '↗ Console',
          link: 'https://app.openma.ai',
          attrs: { target: '_blank', rel: 'noopener' },
        },
      ],
    }),
    mdx(),
  ],
});
