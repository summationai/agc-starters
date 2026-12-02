import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { servePages } from './pages.ts';

test('WEB-1 to WEB-4: anonymous routes, Markdown, overrides and 404s', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'starter-pages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'index.html'), '<div id="root"></div>');
  writeFileSync(join(root, 'robots.txt'), 'custom robots');
  writeFileSync(join(root, 'llms.txt'), 'custom llms');
  const generated = { robots: 'public robots', sitemap: 'public sitemap', llms: 'public llms' };
  writeFileSync(join(root, '.pages.json'), JSON.stringify({
    pages: [{ path: '/', anonymous: true, transactional: false, html: '<h1>Welcome</h1>', markdown: '# Welcome' },
      { path: '/notes', anonymous: false, transactional: false, html: '<h1>Your notes</h1>', markdown: '# Your notes' }],
    notFound: '<h1>Page not found</h1>', anonymous: generated, all: generated, agents: null,
  }));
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
});
