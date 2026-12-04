import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { servePages } from './pages.ts';

test('WEB-1 to WEB-4, APP-14: anonymous routes, Markdown, preview metadata, overrides and 404s', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'starter-pages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'index.html'), '<div id="root"></div>');
  writeFileSync(join(root, 'robots.txt'), 'custom robots');
  writeFileSync(join(root, 'llms.txt'), 'custom llms');
  const generated = { robots: 'public robots', sitemap: 'public sitemap', llms: 'public llms' };
  const bundlePath = join(root, '.pages.json');
  const bundle = {
    pages: [{ path: '/', anonymous: true, transactional: false, html: '<html><head></head><body><h1>Welcome</h1></body></html>', markdown: '# Welcome' },
      { path: '/notes', anonymous: false, transactional: false, html: '<h1>Your notes</h1>', markdown: '# Your notes' }],
    notFound: '<h1>Page not found</h1>', anonymous: generated, all: generated, agents: null,
  };
  writeFileSync(bundlePath, JSON.stringify(bundle));
  const previous = process.env.AGENTCLOUD_APP_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTCLOUD_APP_URL;
    else process.env.AGENTCLOUD_APP_URL = previous;
  });
  delete process.env.AGENTCLOUD_APP_URL;
  const headers = { accept: 'text/markdown' };
  for (const provider of [undefined, 'none', 'edge']) {
    const app = new Hono();
    app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));
    servePages(app, root, provider);
    for (const [path, publicPage] of [['/', provider !== 'edge'], ['/notes', provider === 'none']] as const) {
      const md = await app.request(path, { headers });
      assert.equal(md.status, 200);
      assert.equal(md.headers.get('vary'), publicPage ? 'Accept' : null);
      assert.match(await md.text(), publicPage ? /^# (Welcome|Your notes)$/ : /^<div id="root"><\/div>$/);
    }
    assert.equal(await (await app.request('/robots.txt')).text(), provider === 'edge' ? 'User-agent: *\nDisallow: /\n' : 'custom robots');
    assert.equal((await app.request('/%6clms.txt')).status, provider === 'edge' ? 404 : 200);
    for (const path of ['/no-such-page', '/admin', '/.pages.json', '/%2epages.json']) {
      const missing = await app.request(path);
      assert.equal(missing.status, 404, path);
      assert.equal(await missing.text(), '<h1>Page not found</h1>', path);
    }
    assert.deepEqual(await (await app.request('/api/missing')).json(), { error: 'not found' });
  }

  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.method, 'HEAD');
    assert.equal(init.redirect, 'manual');
    const present = url.hostname === 'brand.example.test';
    assert.equal(url.href, `https://${present ? 'brand' : 'no-brand'}.example.test/.agc/brand/preview.png`);
    return new Response(null, present ? { headers: { 'content-type': 'image/png' } } : { status: 404 });
  });
  for (const host of ['brand', 'no-brand']) {
    process.env.AGENTCLOUD_APP_URL = `https://fixture-user:fixture-pass@${host}.example.test`;
    const app = new Hono();
    servePages(app, root, undefined);
    const html = await (await app.request('/')).text();
    if (host === 'brand') {
      assert.match(html, /<head><meta property="og:image" content="https:\/\/brand\.example\.test\/\.agc\/brand\/preview\.png">/);
      assert.match(html, /name="twitter:image"/);
      assert.match(html, /name="twitter:card" content="summary_large_image"/);
    } else {
      assert.doesNotMatch(html, /og:image|twitter:image|twitter:card/);
    }
  }

  // WEB-3: An app with no anonymous pages must not publish discovery, even with overrides.
  writeFileSync(bundlePath, JSON.stringify({ ...bundle, anonymous: null, pages: bundle.pages.map((page) => ({ ...page, anonymous: false })) }));
  const privateApp = new Hono();
  servePages(privateApp, root, undefined);
  assert.equal(await (await privateApp.request('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
  for (const path of ['/llms.txt', '/sitemap.xml', '/agents.md']) assert.equal((await privateApp.request(path)).status, 404, path);
});
