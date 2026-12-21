import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mdx from '@astrojs/mdx';
import { zhDocLinksIntegration } from './src/remark-zh-links.mjs';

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
      description:
        'Open-source, self-hosted Claude Managed Agents and OpenAI Agents API platform with pluggable sandboxes (E2B, Daytona, Modal, Fly Sprites, Vercel, Blaxel, Cloudflare, Docker).',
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
      components: {
        Head: './src/components/Head.astro',
      },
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
          translations: { 'zh-CN': '快速开始' },
          items: [
            { label: 'Welcome', translations: { 'zh-CN': '欢迎' }, link: '/' },
            { label: 'Quickstart', translations: { 'zh-CN': '5 分钟上手' }, slug: 'quickstart' },
            { label: 'Concepts', translations: { 'zh-CN': '核心概念' }, slug: 'concepts' },
            {
              label: 'Egress & credentials',
              translations: { 'zh-CN': '出站代理与凭据隔离' },
              slug: 'concepts/egress-and-credentials',
            },
            { label: 'Sandboxes', translations: { 'zh-CN': '沙箱' }, slug: 'sandboxes' },
            {
              label: 'CMA compatibility',
              translations: { 'zh-CN': 'CMA 兼容性' },
              slug: 'claude-managed-agents-compatibility',
            },
            {
              label: 'OpenMatter Super-agent',
              translations: { 'zh-CN': 'OpenMatter 超级智能体' },
              slug: 'ecosystem/openmatter-super-agent',
            },
          ],
        },
        {
          label: 'Use the Console',
          translations: { 'zh-CN': '使用控制台' },
          items: [
            {
              label: 'Getting Started',
              translations: { 'zh-CN': '控制台入门' },
              slug: 'console/getting-started',
            },
            {
              label: 'Connect Integrations',
              translations: { 'zh-CN': '连接集成' },
              slug: 'console/integrations',
            },
          ],
        },
        {
          label: 'Build with the API',
          translations: { 'zh-CN': '使用 API 构建' },
          items: [
            { label: 'REST API', translations: { 'zh-CN': 'REST API' }, slug: 'build/api' },
            {
              label: 'Kimi Hosted Agents (Node preview)',
              translations: { 'zh-CN': 'Kimi Hosted Agents（Node 预览）' },
              slug: 'build/kimi-hosted-agents',
            },
            { label: 'CLI & SDK', translations: { 'zh-CN': 'CLI 与 SDK' }, slug: 'build/cli-sdk' },
            {
              label: 'Skills & Tools',
              translations: { 'zh-CN': '技能与工具' },
              slug: 'build/skills-and-tools',
            },
            {
              label: 'Browser Automation',
              translations: { 'zh-CN': '浏览器自动化' },
              slug: 'build/browser-automation',
            },
            {
              label: 'Vault & MCP',
              translations: { 'zh-CN': '凭据库与 MCP' },
              slug: 'build/vault-and-mcp',
            },
            {
              label: 'Custom Integrations',
              translations: { 'zh-CN': '自定义集成' },
              slug: 'build/integrations',
            },
            { label: 'Evals', translations: { 'zh-CN': '评测（Evals）' }, slug: 'build/evals' },
          ],
        },
        {
          label: 'Self-host',
          translations: { 'zh-CN': '自托管部署' },
          items: [
            { label: 'Overview', translations: { 'zh-CN': '总览' }, slug: 'self-host/overview' },
            {
              label: 'Node + Docker (no Cloudflare)',
              translations: { 'zh-CN': 'Node + Docker（无需 Cloudflare）' },
              slug: 'self-host/node-docker',
            },
            {
              label: 'Deploy on Fly.io',
              translations: { 'zh-CN': '部署到 Fly.io' },
              slug: 'self-host/fly',
            },
            {
              label: 'Deploy on Render',
              translations: { 'zh-CN': '部署到 Render' },
              slug: 'self-host/render',
            },
            {
              label: 'Managed Runtime Host',
              translations: { 'zh-CN': '托管运行时宿主' },
              slug: 'self-host/managed-runtime-host',
            },
            {
              label: 'Sandbox & persistence',
              translations: { 'zh-CN': '沙箱与持久化' },
              slug: 'self-host/sandbox-persistence',
            },
            {
              label: 'Execution backend contract',
              translations: { 'zh-CN': '执行后端接入契约' },
              slug: 'self-host/sandbox-backend',
            },
            {
              label: 'Sandbox providers',
              translations: { 'zh-CN': '沙箱提供方' },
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
                { label: 'boxd', slug: 'self-host/sandbox/boxd' },
              ],
            },
            {
              label: 'Deploy on Cloudflare',
              translations: { 'zh-CN': '部署到 Cloudflare' },
              slug: 'self-host/deploy',
            },
            {
              label: 'OAuth Apps',
              translations: { 'zh-CN': 'OAuth 应用' },
              slug: 'self-host/oauth-apps',
            },
            {
              label: 'Operations',
              translations: { 'zh-CN': '运维指南' },
              slug: 'self-host/operations',
            },
          ],
        },
        {
          label: 'Reference',
          translations: { 'zh-CN': '参考手册' },
          items: [
            {
              label: 'Configuration',
              translations: { 'zh-CN': '配置参考' },
              slug: 'reference/configuration',
            },
            {
              label: 'API Endpoints',
              translations: { 'zh-CN': 'API 端点' },
              slug: 'reference/api',
            },
            { label: 'Glossary', translations: { 'zh-CN': '术语表' }, slug: 'reference/glossary' },
          ],
        },
        {
          label: 'Contribute',
          translations: { 'zh-CN': '参与贡献' },
          items: [
            { label: 'Contributing', translations: { 'zh-CN': '贡献指南' }, slug: 'contribute' },
            {
              label: 'State Machines',
              translations: { 'zh-CN': '状态机' },
              slug: 'contribute/state-machines',
            },
            {
              label: 'Recovery & Idempotency',
              translations: { 'zh-CN': '恢复与幂等性' },
              slug: 'contribute/recovery-and-idempotency',
            },
          ],
        },
        {
          // Guides on the marketing site. External links, so the ↗ glyph
          // applies here too (see the Console entry below).
          label: 'Guides',
          translations: { 'zh-CN': '延伸阅读' },
          collapsed: true,
          items: [
            {
              label: '↗ What is Claude Managed Agents?',
              translations: { 'zh-CN': '↗ 什么是 Claude Managed Agents？' },
              link: 'https://openma.ai/what-is-claude-managed-agents/',
            },
            {
              label: '↗ Claude Managed Agents alternatives',
              translations: { 'zh-CN': '↗ Claude Managed Agents 替代方案' },
              link: 'https://openma.ai/claude-managed-agents-alternative/',
            },
            {
              label: '↗ Self-hosted AI agents',
              translations: { 'zh-CN': '↗ 自托管 AI Agent' },
              link: 'https://openma.ai/self-hosted-ai-agents/',
            },
            {
              label: '↗ Open-source managed agents',
              translations: { 'zh-CN': '↗ 开源托管 Agent 平台' },
              link: 'https://openma.ai/open-source-managed-agents/',
            },
          ],
        },
        {
          // ↗ glyph in label is load-bearing: Starlight 0.38.4 doesn't
          // paint an external-link affordance on sidebar entries, so
          // without this prefix the Console link looks identical to
          // internal docs links.
          label: '↗ Console',
          translations: { 'zh-CN': '↗ 控制台' },
          link: 'https://app.openma.ai',
          attrs: { target: '_blank', rel: 'noopener' },
        },
      ],
    }),
    mdx(),
    zhDocLinksIntegration(),
  ],
});
