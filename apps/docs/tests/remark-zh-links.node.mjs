import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  prefixZhDocHref,
  satteriZhDocLinks,
  zhDocLinksIntegration,
} from '../src/remark-zh-links.mjs';

const DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/content/docs');

function collectMdxFiles(dir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (prefix === '' && entry.name === 'zh-cn') continue;
      results.push(...collectMdxFiles(path.join(dir, entry.name), rel));
    } else if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) {
      results.push(rel);
    }
  }
  return results.sort();
}

test('prefixes all docs roots and leaves non-doc or external hrefs unchanged', () => {
  assert.equal(prefixZhDocHref('/self-host/overview/'), '/zh-cn/self-host/overview/');
  assert.equal(
    prefixZhDocHref('/self-host/sandbox-persistence/#acp-native-session-persistence'),
    '/zh-cn/self-host/sandbox-persistence/#acp-native-session-persistence',
  );
  assert.equal(
    prefixZhDocHref('/concepts/egress-and-credentials/'),
    '/zh-cn/concepts/egress-and-credentials/',
  );
  assert.equal(prefixZhDocHref('/sandboxes/'), '/zh-cn/sandboxes/');
  assert.equal(prefixZhDocHref('/sandboxes'), '/zh-cn/sandboxes');
  assert.equal(
    prefixZhDocHref('/claude-managed-agents-compatibility/'),
    '/zh-cn/claude-managed-agents-compatibility/',
  );
  assert.equal(
    prefixZhDocHref('/ecosystem/openmatter-super-agent/'),
    '/zh-cn/ecosystem/openmatter-super-agent/',
  );
  assert.equal(prefixZhDocHref('/'), '/zh-cn/');
  assert.equal(prefixZhDocHref('/zh-cn/quickstart/'), '/zh-cn/quickstart/');
  assert.equal(prefixZhDocHref('https://app.openma.ai'), 'https://app.openma.ai');
  assert.equal(prefixZhDocHref('#steps'), '#steps');
  assert.equal(prefixZhDocHref('/favicon.svg'), '/favicon.svg');
});

test('satteri plugin activates only for zh-cn sources and rewrites links and JSX hrefs', () => {
  const factory = satteriZhDocLinks();

  assert.equal(
    factory({ fileURL: pathToFileURL('/workspace/apps/docs/src/content/docs/quickstart.mdx') }),
    undefined,
  );

  const plugin = factory({
    fileURL: pathToFileURL('/workspace/apps/docs/src/content/docs/zh-cn/quickstart.mdx'),
  });
  assert.ok(plugin);

  const mutations = [];
  const ctx = {
    setProperty(node, key, value) {
      mutations.push({ node, key, value });
    },
  };

  const linkNode = { type: 'link', url: '/concepts/' };
  plugin.link(linkNode, ctx);

  const defNode = { type: 'definition', url: '/sandboxes/' };
  plugin.definition(defNode, ctx);

  const jsxFlowNode = {
    type: 'mdxJsxFlowElement',
    name: 'LinkCard',
    attributes: [
      { type: 'mdxJsxAttribute', name: 'title', value: 'API' },
      { type: 'mdxJsxAttribute', name: 'href', value: '/build/api/' },
    ],
  };
  plugin.mdxJsxFlowElement(jsxFlowNode, ctx);

  const externalJsxNode = {
    type: 'mdxJsxTextElement',
    name: 'a',
    attributes: [{ type: 'mdxJsxAttribute', name: 'href', value: 'https://openma.ai' }],
  };
  plugin.mdxJsxTextElement(externalJsxNode, ctx);

  assert.equal(mutations.length, 3);
  assert.deepEqual(mutations[0], { node: linkNode, key: 'url', value: '/zh-cn/concepts/' });
  assert.deepEqual(mutations[1], { node: defNode, key: 'url', value: '/zh-cn/sandboxes/' });
  assert.deepEqual(mutations[2], {
    node: jsxFlowNode,
    key: 'attributes',
    value: [
      { type: 'mdxJsxAttribute', name: 'title', value: 'API' },
      { type: 'mdxJsxAttribute', name: 'href', value: '/zh-cn/build/api/' },
    ],
  });
});

test('Astro integration registers plugin on Sätteri processor and fails closed otherwise', () => {
  const integration = zhDocLinksIntegration();
  const mdastPlugins = [];
  integration.hooks['astro:config:setup']({
    config: { markdown: { processor: { name: 'satteri', options: { mdastPlugins } } } },
  });
  assert.equal(mdastPlugins.length, 1);

  assert.throws(() => {
    integration.hooks['astro:config:setup']({
      config: { markdown: { processor: { name: 'unified', options: {} } } },
    });
  }, /Sätteri/);
});

test('every English docs page has a matching zh-cn translation', () => {
  const englishFiles = collectMdxFiles(DOCS_DIR);
  const missing = englishFiles.filter(
    (rel) => !fs.existsSync(path.join(DOCS_DIR, 'zh-cn', rel)),
  );
  assert.deepEqual(missing, []);
});
