// WEB-1 to WEB-4: plain HTTP against the built, running app. No browser, JavaScript or session.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import type { Container, Env } from '../lib/env.ts';
import { fail, pass, type TestResult } from '../lib/report.ts';

const routes = [
  ['/', 'This app is ready to build.'],
  ['/notes', 'Your notes'],
  ['/agents', 'Use this app with your agent'],
  ['/agents/consent', 'Connect your agent'],
  ['/agents/approve/00000000-0000-4000-8000-000000000001', 'Approve an agent action'],
] as const;
const site = 'https://starter.example.test';

export async function checkPages(base: string, mode: 'signin' | 'none' | 'edge' | 'preview', origin = base, training = 'no') {
  const get = async (path: string, accept = 'text/html') => {
    const r = await fetch(`${base}${path}`, { headers: { accept, ...(mode === 'preview' ? { 'x-agc-preview': 'private' } : {}) } });
    return { status: r.status, type: r.headers.get('content-type') ?? '', vary: r.headers.get('vary'), link: r.headers.get('link'), body: await r.text() };
  };
  const titles = new Set<string>();
  const descriptions = new Set<string>();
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
      assert.equal(page.link, `<${path}?format=markdown>; rel="alternate"; type="text/markdown"`);
      const alt = await get(`${path}?format=markdown`, '*/*');
      assert.equal(alt.status, 200);
      assert.match(alt.type, /^text\/markdown\b/);
      assert.equal(alt.body, md.body);
      assert.match(page.body, /<div id="root" data-prerendered>/);
      assert.match(page.body, /<head>[\s\S]*name="agent:instructions" content="\/llms\.txt"[\s\S]*name="agent:documentation" content="\/(llms\.txt|agents\.md)"[\s\S]*<\/head>/);
      assert.equal(md.status, 200, path);
      assert.match(md.type, /^text\/markdown\b/, path);
      assert.ok(md.body.includes(`# ${title}`), path);
      for (const r of [page, md]) assert.equal(r.vary, 'Accept', path);
      assert.match((await get(path, 'text/markdown;q=0, text/html')).type, /^text\/html\b/);
      assert.match((await get(path, 'text/markdown;q=0.5, text/html;q=0.9')).type, /^text\/html\b/);
    } else {
      assert.doesNotMatch(page.body, /<h1|data-prerendered|agent:(instructions|documentation)/, path);
      assert.equal(md.body, page.body, path);
      assert.match(md.type, /^text\/html\b/, path);
      assert.equal(page.link, null);
      assert.match((await get(`${path}?format=markdown`)).type, /^text\/html\b/, path);
    }
  }
  for (const path of ['/not-a-page', '/notes/unknown', '/agents/unknown', '/agents/approve/id/extra', '/.pages.json', '/%2epages.json']) {
    const missing = await get(path, 'text/markdown');
    assert.equal(missing.status, 404, path);
    assert.match(missing.type, /^text\/html\b/, path);
    assert.match(missing.body, /<h1[^>]*>Page not found<\/h1>/, path);
  }
  const root = await get('/');
  const script = root.body.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script, 'the browser still gets its entry point');
  const asset = await get(script);
  assert.equal(asset.status, 200, script);
  assert.match(asset.type, /javascript/);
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
    for (const r of [sitemap, llms, await get('/agents.md'), await get('/%6clms.txt')]) assert.equal(r.status, 404);
  } else {
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.type, /^application\/xml\b/);
    assert.equal(llms.status, 200);
    assert.match(llms.type, /^text\/plain\b/);
    const list = mode === 'signin' ? ['/'] : ['/', '/notes', '/agents', '/agents/consent'];
    assert.match(sitemap.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">[\s\S]*<\/urlset>\n$/);
    assert.deepEqual([...sitemap.body.matchAll(/<url><loc>(.*?)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod><\/url>/g)].map((m) => m[1]), list.map((p) => origin + p));
    assert.deepEqual([...llms.body.matchAll(/^\s*- \[.*?\]\((.*?)\)$/gm)].map((m) => m[1]), list);
    const allow = list.flatMap((p) => [`${p}$`, `${p}?format=markdown$`]);
    if (mode === 'none') allow.push('/agents/approve/*');
    assert.deepEqual([...robots.body.matchAll(/^Allow: (.*)$/gm)].map((m) => m[1]), allow);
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
  const appEnv = env.appEnv({ AGENTCLOUD_APP_URL: site });
  const mount = `${manifest}:/app/agentcloud.toml:ro`;
  const start = async (name: string, envVars: Record<string, string>, mounts: string[]) => {
    const c = await env.web(name, envVars, { alias: false, mounts });
    assert.notEqual(await env.ready(c, 60_000), undefined, `${name} became ready`);
    return env.base(c);
  };
  try {
    // The default test server has no canonical origin set, so use the request origin for its generated sitemap.
    await checkPages(env.base(web), 'signin');
    await checkPages(await start('web-no-auth', appEnv, [mount]), 'none', site, 'yes');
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
    return pass('plain HTTP checked page-specific HTML and Markdown, discovery and overrides, signed-in-only exclusions, and UI and API 404s');
  } catch (e) {
    return fail(String(e));
  }
}
