import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOC_ROOTS = [
  '/build/',
  '/claude-managed-agents-compatibility/',
  '/concepts/',
  '/console/',
  '/contribute/',
  '/ecosystem/',
  '/quickstart/',
  '/reference/',
  '/sandboxes/',
  '/self-host/',
];

/** Prefix a root-absolute docs href so a zh-cn page stays on the Chinese site. */
export function prefixZhDocHref(url) {
  if (typeof url !== 'string' || url.length === 0) return url;
  if (
    url.startsWith('#')
    || url.startsWith('mailto:')
    || url.startsWith('http://')
    || url.startsWith('https://')
  ) {
    return url;
  }
  const hashAt = url.indexOf('#');
  const pathname = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return url;
  if (pathname === '/zh-cn' || pathname.startsWith('/zh-cn/')) return url;
  const isHome = pathname === '/';
  const normalizedPathname = pathname.endsWith('/') ? pathname : `${pathname}/`;
  const isDoc = isHome || DOC_ROOTS.some((root) => normalizedPathname.startsWith(root));
  if (!isDoc) return url;
  if (isHome) return `/zh-cn/${hash}`;
  return `/zh-cn${pathname}${hash}`;
}

export function isZhCnDocPath(fileOrUrl) {
  if (!fileOrUrl) return false;
  const raw = fileOrUrl instanceof URL ? fileURLToPath(fileOrUrl) : String(fileOrUrl);
  const normalized = raw.split(path.sep).join('/');
  return normalized.includes('/content/docs/zh-cn/');
}

function rewriteSatteriJsxHref(node, ctx) {
  let changed = false;
  const nextAttributes = (node.attributes ?? []).map((attr) => {
    if (attr.type === 'mdxJsxAttribute' && attr.name === 'href' && typeof attr.value === 'string') {
      const next = prefixZhDocHref(attr.value);
      if (next !== attr.value) {
        changed = true;
        return { ...attr, value: next };
      }
    }
    return attr;
  });
  if (changed) {
    ctx.setProperty(node, 'attributes', nextAttributes);
  }
}

/** Sätteri mdast plugin factory: Chinese docs keep English absolute-link paths, rewritten to /zh-cn/. */
export function satteriZhDocLinks() {
  return ({ fileURL }) => {
    if (!isZhCnDocPath(fileURL)) return undefined;
    return {
      name: 'openma-zh-doc-links',
      link(node, ctx) {
        const next = prefixZhDocHref(node.url);
        if (next !== node.url) ctx.setProperty(node, 'url', next);
      },
      definition(node, ctx) {
        const next = prefixZhDocHref(node.url);
        if (next !== node.url) ctx.setProperty(node, 'url', next);
      },
      mdxJsxFlowElement(node, ctx) {
        rewriteSatteriJsxHref(node, ctx);
      },
      mdxJsxTextElement(node, ctx) {
        rewriteSatteriJsxHref(node, ctx);
      },
    };
  };
}

/** Astro 7 integration that registers `satteriZhDocLinks` on the Sätteri processor. */
export function zhDocLinksIntegration() {
  return {
    name: 'openma-zh-doc-links',
    hooks: {
      'astro:config:setup'({ config }) {
        const processor = config.markdown?.processor;
        if (processor?.name === 'satteri' && Array.isArray(processor.options?.mdastPlugins)) {
          processor.options.mdastPlugins.push(satteriZhDocLinks());
        } else {
          throw new Error(
            `Expected Astro Sätteri markdown processor for zh-cn link rewriting, got ${processor?.name ?? 'none'}`,
          );
        }
      },
    },
  };
}
