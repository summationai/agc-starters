// WEB-1 to WEB-4: plain HTTP against the built, running app. No browser, JavaScript or session.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { PLATFORM, PLATFORM_NO_BRAND, type Container, type Env } from '../lib/env.ts';
import { fail, pass, type TestResult } from '../lib/report.ts';

const routes = [
  ['/', 'This app is ready to build.'],
  ['/notes', 'Your notes'],
  ['/agents', 'Use this app with your agent'],
] as const;
const transactionalPages = [
  ['/agents/consent', 'Connect your agent'],
  ['/agents/approve/00000000-0000-4000-8000-000000000001', 'Approve an agent action'],
] as const;
const transactionalHandlers = [
  ['/auth/sign-in', 'GET', 302], ['/auth/callback', 'GET', 400],
  ['/auth/sign-out', 'POST', 200], ['/oauth/authorize', 'GET', 400],
] as const;
const imageTags = /(?:property|name)="(?:og:image|twitter:image|twitter:card)"/;

// RFC 9309 path matching for ASCII URL targets in the default (*) user-agent group.
export function robotsAllows(robots: string, target: string): boolean {
  let longest = -1;
  let allowed = true;
  let wildcard = false;
  let sawRule = false;
  for (const [, field, pattern] of robots.matchAll(/^(User-agent|Allow|Disallow):[ \t]*([^#\s]+)?[ \t]*(?:#[^\r\n]*)?\r?$/gim)) {
    const directive = field.toLowerCase();
    if (directive === 'user-agent') {
      if (sawRule && wildcard) break;
      wildcard ||= pattern === '*';
      sawRule = false;
      continue;
    }
    sawRule = true;
    if (!wildcard || !pattern) continue;
    const anchored = pattern.endsWith('$');
    const glob = anchored ? pattern.slice(0, -1) : pattern;
    const regex = glob.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    if (!new RegExp(`^${regex}${anchored ? '$' : ''}`).test(target)) continue;
    const length = Buffer.byteLength(glob);
    if (length > longest || (length === longest && directive === 'allow')) {
      longest = length;
      allowed = directive === 'allow';
    }
  }
  return allowed;
}

export async function checkPages(base: string, mode: 'signin' | 'none' | 'edge' | 'preview', origin = base, training = 'no', preview?: string) {
  const get = async (path: string, accept = 'text/html') => {
    const r = await fetch(`${base}${path}`, { headers: { accept, ...(mode === 'preview' ? { 'x-agc-preview': 'private' } : {}) } });
    return { status: r.status, type: r.headers.get('content-type') ?? '', vary: r.headers.get('vary'), link: r.headers.get('link'), cache: r.headers.get('cache-control'), body: await r.text() };
  };
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  const agents = await get('/agents.md');
  const documentation = agents.status === 200 ? '/agents.md' : '/llms.txt';
  if (agents.status === 200) assert.match(agents.type, /^text\/markdown\b/);
  else assert.equal(agents.status, 404);
  for (const [path, title] of routes) {
    const page = await get(path);
    const md = await get(path, 'text/markdown');
    assert.equal(page.status, 200, path);
    assert.match(page.type, /^text\/html\b/, path);
    if (mode === 'none' || (mode === 'signin' && path === '/')) {
      const heading = page.body.match(/<h1\b[^>]*>(.*?)<\/h1>/)?.[1]?.replace(/<!--.*?-->/g, '');
      assert.equal(heading, title, path);
      const pageTitle = page.body.match(/<title>([^<]+)<\/title>/)?.[1];
      const description = page.body.match(/<meta name="description" content="([^"]+)">/)?.[1];
      assert.ok(pageTitle && !titles.has(pageTitle), `${path} has its own title`);
      assert.ok(description && !descriptions.has(description), `${path} has its own description`);
      titles.add(pageTitle);
      descriptions.add(description);
      assert.ok(page.body.includes(`<link rel="canonical" href="${origin}${path}">`));
      for (const [name, value] of Object.entries({ title: pageTitle, description, url: origin + path, type: 'website' })) {
        assert.ok(page.body.includes(`<meta property="og:${name}" content="${value}">`));
      }
      // APP-14: image metadata is in the served head, not inserted by browser code.
      if (preview) {
        const head = page.body.match(/<head>[\s\S]*?<\/head>/)?.[0] ?? '';
        assert.ok(head.includes(`<meta property="og:image" content="${preview}">`), path);
        assert.ok(head.includes(`<meta name="twitter:image" content="${preview}">`), path);
        assert.ok(head.includes('<meta name="twitter:card" content="summary_large_image">'), path);
      } else {
        assert.doesNotMatch(page.body, imageTags, path);
      }
      assert.doesNotMatch(md.body, imageTags, path);
      assert.equal(page.link, `<${path}?format=markdown>; rel="alternate"; type="text/markdown"`);
      const alt = await get(`${path}?format=markdown`, '*/*');
      assert.equal(alt.status, 200);
      assert.match(alt.type, /^text\/markdown\b/);
      assert.equal(alt.body, md.body);
      assert.match(page.body, /<div id="root" data-prerendered>/);
      const discoveryHead = page.body.match(/<head>[\s\S]*?<\/head>/)?.[0] ?? '';
      assert.ok(discoveryHead.includes('name="agent:instructions" content="/llms.txt"'), path);
      assert.ok(discoveryHead.includes(`name="agent:documentation" content="${documentation}"`), path);
      assert.equal(md.status, 200, path);
      assert.match(md.type, /^text\/markdown\b/, path);
      assert.ok(md.body.includes(`# ${title}`), path);
      for (const r of [page, md]) assert.equal(r.vary, 'Accept', path);
      assert.match((await get(path, 'text/markdown;q=0, text/html')).type, /^text\/html\b/);
      assert.match((await get(path, 'text/markdown;q=0.5, text/html;q=0.9')).type, /^text\/html\b/);
    } else {
      assert.doesNotMatch(page.body, /<h1|data-prerendered|agent:(instructions|documentation)/, path);
      assert.doesNotMatch(page.body, imageTags, path);
      assert.equal(md.body, page.body, path);
      assert.match(md.type, /^text\/html\b/, path);
      assert.equal(page.link, null);
      assert.match((await get(`${path}?format=markdown`)).type, /^text\/html\b/, path);
    }
  }
  // WEB-2: Opt out without changing the HTML view or the authentication handlers' browser behavior.
  for (const [path, title] of transactionalPages) {
    const page = await get(path);
    assert.equal(page.status, 200, path);
    assert.match(page.type, /^text\/html\b/, path);
    assert.match(page.body, /<head>[\s\S]*?<meta name="robots" content="noindex">[\s\S]*?<\/head>/, path);
    assert.doesNotMatch(page.body, imageTags, path);
    if (mode === 'none') assert.match(page.body, new RegExp(`<h1[^>]*>${title}<`), path);
    else assert.match(page.body, /<div id="root"><\/div>/, path);
    for (const alternate of [page, await get(path, 'text/markdown'), await get(`${path}?format=markdown`)]) {
      assert.equal(alternate.body, page.body, path);
      assert.equal(alternate.link, null, path);
      assert.equal(alternate.vary, null, path);
    }
  }
  for (const [path, method, status] of transactionalHandlers) {
    const r = await fetch(`${base}${path}?format=markdown`, {
      method, redirect: 'manual', headers: { accept: 'text/markdown', 'content-type': 'application/json' },
    });
    assert.equal(r.status, status, path);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex', path);
    assert.equal(r.headers.get('link'), null, path);
  }
  for (const path of ['/not-a-page', '/notes/unknown', '/agents/unknown', '/agents/approve/id/extra', '/.pages.json', '/%2epages.json']) {
    const missing = await get(path, 'text/markdown');
    assert.equal(missing.status, 404, path);
    assert.match(missing.type, /^text\/html\b/, path);
    assert.match(missing.body, /<h1[^>]*>Page not found<\/h1>/, path);
  }
  const root = await get('/');
  const script = root.body.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script && script.startsWith('/assets/'), 'the browser still gets its Vite entry point');
  const asset = await get(script);
  assert.equal(asset.status, 200, script);
  assert.match(asset.type, /javascript/);
  // WEB-4: Only content-addressed files are immutable; HTML and mutable public files must stay fresh.
  assert.equal(asset.cache, 'public, max-age=31536000, immutable', script);
  assert.equal(root.cache, 'no-store', '/');
  const index = await get('/index.html');
  assert.equal(index.status, 404);
  assert.equal(index.cache, 'no-store', '/index.html');
  const missingAsset = await get('/assets/conformance-missing.js');
  assert.equal(missingAsset.status, 404);
  assert.doesNotMatch(missingAsset.cache ?? '', /immutable/);
  const api404 = await get('/api/not-a-route', 'text/markdown');
  assert.equal(api404.status, 404);
  assert.match(api404.type, /json/);
  const robots = await get('/robots.txt');
  const sitemap = await get('/sitemap.xml');
  const llms = await get('/llms.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.type, /^text\/plain\b/);
  if (mode === 'edge' || mode === 'preview') {
    assert.equal(robots.body, 'User-agent: *\nDisallow: /\n');
    for (const r of [sitemap, llms, agents, await get('/%6clms.txt')]) assert.equal(r.status, 404);
  } else {
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.type, /^application\/xml\b/);
    assert.equal(llms.status, 200);
    assert.match(llms.type, /^text\/plain\b/);
    const list = mode === 'signin' ? ['/'] : routes.map(([path]) => path);
    assert.match(sitemap.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">[\s\S]*<\/urlset>\n$/);
    assert.deepEqual([...sitemap.body.matchAll(/<url><loc>(.*?)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod><\/url>/g)].map((m) => m[1]), list.map((p) => origin + p));
    assert.deepEqual([...llms.body.matchAll(/^\s*- \[.*?\]\((.*?)\)$/gm)].map((m) => m[1]), list);
    for (const path of ['/agents/consent', '/agents/approve/', ...transactionalHandlers.map(([path]) => path)]) {
      for (const discovery of [sitemap, llms]) assert.ok(!discovery.body.includes(path), `${path} is not listed`);
    }
    const image = '/images/conformance.svg';
    const imageResponse = await get(image);
    assert.equal(imageResponse.status, 200, image);
    assert.match(imageResponse.type, /^image\/svg\+xml/, image);
    assert.equal(imageResponse.cache, 'no-cache', image);
    const allow = [
      ...list.flatMap((path) => [path, `${path}?format=markdown`]),
      '/robots.txt', '/sitemap.xml', '/llms.txt', script, image, ...(agents.status === 200 ? ['/agents.md'] : []),
      '/favicon.ico', '/apple-touch-icon.png', '/.agc/brand/preview.png', '/.agc/brand/v/example/preview.png',
    ];
    const block = [
      '/not-a-page', '/index.html', '/.pages.json', '/.prerender/prerender.js', '/.vite/manifest.json', '/api/notes', '/auth/sign-in',
      '/agents/consent', '/agents/approve/id', '/llms.txt.bak', `${script}.bak`, '/images/unlisted.svg', '/.agc/other',
      ...(agents.status === 404 ? ['/agents.md'] : []),
      ...(mode === 'signin' ? ['/notes', '/notes?format=markdown', '/agents'] : ['/notes/unknown']),
    ];
    for (const path of allow) assert.ok(robotsAllows(robots.body, path), `robots.txt allows ${path}`);
    for (const path of block) assert.ok(!robotsAllows(robots.body, path), `robots.txt disallows ${path}`);
    assert.match(robots.body, /^User-agent: \*$/m);
    assert.match(robots.body, /^Disallow: \/$/m);
    assert.ok(robots.body.includes(`Sitemap: ${origin}/sitemap.xml`));
    assert.ok(robots.body.includes(`Content-Signal: search=yes, ai-input=yes, ai-train=${training}\n`));
  }
}

export async function publicPages(env: Env, web: Container): Promise<TestResult> {
  const manifest = join(env.tmp, 'no-auth.toml');
  writeFileSync(manifest, stringify({ ...parse(readFileSync(join(env.stack.dir, 'agentcloud.toml'), 'utf8')), auth: { provider: 'none' }, discovery: { ai_train: true } }));
  const robots = join(env.tmp, 'robots.txt');
  const custom = 'User-agent: *\nDisallow: /custom\n';
  writeFileSync(robots, custom);
  const appEnv = env.appEnv({ AGENTCLOUD_APP_URL: PLATFORM });
  const mount = `${manifest}:/app/agentcloud.toml:ro`;
  const start = async (name: string, envVars: Record<string, string>, mounts: string[]) => {
    const c = await env.web(name, envVars, { alias: false, mounts });
    assert.notEqual(await env.ready(c, 60_000), undefined, `${name} became ready`);
    return env.base(c);
  };
  try {
    // The default test server has no canonical origin set, so use the request origin for its generated sitemap.
    await checkPages(env.base(web), 'signin');
    const preview = `${PLATFORM}/.agc/brand/preview.png`;
    await checkPages(await start('web-signin-with-preview', appEnv, []), 'signin', PLATFORM, 'no', preview);
    await checkPages(await start('web-no-auth', appEnv, [mount]), 'none', PLATFORM, 'yes', preview);
    // The second fake platform hostname answers 404 for exactly the same image path.
    await checkPages(await start('web-no-image', { ...appEnv, AGENTCLOUD_APP_URL: PLATFORM_NO_BRAND }, [mount]), 'none', PLATFORM_NO_BRAND, 'yes');
    const overrides = ['robots.txt', 'sitemap.xml', 'llms.txt'].map((f) => `${robots}:/app/web/dist/${f}:ro`);
    await checkPages(await start('web-edge-pages', { ...appEnv, AGC_AUTH_PROVIDER: 'edge' }, [mount, ...overrides]), 'edge');
    await checkPages(env.base(web), 'preview');
    const override = await start('web-robots', { ...appEnv, AGC_AUTH_PROVIDER: 'none' }, [`${robots}:/app/web/dist/robots.txt:ro`]);
    const notes = await fetch(`${override}/notes`, { headers: { accept: 'text/markdown' } });
    assert.match(notes.headers.get('content-type') ?? '', /^text\/markdown\b/);
    assert.match(await notes.text(), /^# Your notes$/m);
    const res = await fetch(`${override}/robots.txt`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), custom);
    return pass('plain HTTP checked page-specific HTML and Markdown, presence and absence of preview tags, discovery and overrides, signed-in-only exclusions, asset caching, and UI and API 404s');
  } catch (e) {
    return fail(String(e));
  }
}
