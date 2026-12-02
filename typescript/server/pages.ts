import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context, Env, Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';

export type Discovery = { robots: string; sitemap: string; llms: string };
type Page = { path: string; anonymous: boolean; html: string; markdown: string };
type Bundle = { pages: Page[]; notFound: string; anonymous: Discovery; all: Discovery; agents: string | null };
const assets = '.pages.json';
const robots = 'User-agent: *\nDisallow: /\n';
const files = { 'robots.txt': ['robots', 'text/plain'], 'sitemap.xml': ['sitemap', 'application/xml'], 'llms.txt': ['llms', 'text/plain'] } as const;

function quality(accept: string, type: string): number {
  return Math.max(0, ...accept.toLowerCase().split(',').flatMap((part) => {
    const [media, ...params] = part.split(';').map((s) => s.trim());
    if (media !== type) return [];
    const q = Number(params.find((p) => p.startsWith('q='))?.slice(2) ?? '1');
    return q >= 0 && q <= 1 ? [q] : [];
  }));
}

// WEB-1 to WEB-4: route and visibility first, then static files. API routes are already registered.
export function servePages<E extends Env>(app: Hono<E>, root: string, provider: string | undefined, aiTrain = false) {
  const index = readFileSync(join(root, 'index.html'), 'utf8');
  const built = JSON.parse(readFileSync(join(root, assets), 'utf8')) as Bundle;
  const staticFile = serveStatic({ root });
  const overrides = new Map(Object.keys(files).flatMap((file) => existsSync(join(root, file)) ? [[file, readFileSync(join(root, file), 'utf8')] as const] : []));
  const document = (c: Context, body: string, type: string, status: 200 | 404 = 200) => c.body(body, status, {
    'Content-Type': `${type}; charset=UTF-8`, 'Cache-Control': 'no-store',
  });
  app.get('*', async (c) => {
    // Hono decodes pathname segments before routing. Use the same normalized path to recognize reserved files.
    const path = c.req.path.replace(/\/+$/, '') || '/';
    const discovery = provider === 'edge' || process.env.AGC_PREVIEW_EXPIRES_AT || c.req.header('X-Agc-Preview') === 'private'
      ? null : provider === 'none' ? built.all : built.anonymous;
    const file = path.slice(1);
    const origin = () => (URL.parse(process.env.AGENTCLOUD_APP_URL ?? '')?.origin ?? new URL(c.req.url).origin).replaceAll('&', '&amp;');
    if (Object.hasOwn(files, file)) {
      const [key, type] = files[file as keyof typeof files];
      if (!discovery) return file === 'robots.txt' ? document(c, robots, type) : document(c, built.notFound, 'text/html', 404);
      const generated = key === 'llms' ? discovery.llms : discovery[key].replaceAll('__APP_ORIGIN__', origin).replaceAll('__AI_TRAIN__', aiTrain ? 'yes' : 'no');
      return document(c, overrides.get(file) ?? generated, type);
    }
    if (file === 'agents.md') return discovery && built.agents !== null ? document(c, built.agents, 'text/markdown') : document(c, built.notFound, 'text/html', 404);
    const page = built.pages.find((p) => p.path === path || (p.path.endsWith('/*') && path.startsWith(p.path.slice(0, -1)) && !path.slice(p.path.length - 1).includes('/')));
    if (page) {
      if (!discovery || (provider !== 'none' && !page.anonymous)) return document(c, index, 'text/html');
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      c.header('Vary', 'Accept');
      c.header('Link', `<${encoded}?format=markdown>; rel="alternate"; type="text/markdown"`);
      const accept = c.req.header('Accept') ?? '';
      const md = quality(accept, 'text/markdown');
      if (c.req.query('format') === 'markdown' || (md > 0 && md >= quality(accept, 'text/html'))) {
        return document(c, page.markdown, 'text/markdown');
      }
      return document(c, page.html.replaceAll('__PAGE_URL__', () => origin() + encoded), 'text/html');
    }
    if (file !== assets && file !== 'index.html') {
      const asset = await staticFile(c, async () => {});
      if (asset) return asset;
    }
    return document(c, built.notFound, 'text/html', 404);
  });
}
