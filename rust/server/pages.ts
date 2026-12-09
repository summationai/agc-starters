import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context, Env, Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';

export type Discovery = { robots: string; sitemap: string; llms: string };
type Page = { path: string; anonymous: boolean; transactional: boolean; html: string; markdown: string };
type Bundle = { pages: Page[]; notFound: string; anonymous: Discovery | null; all: Discovery | null; agents: string | null };
const withHead = (html: string, tags: string) => html.replace('</head>', () => `${tags}</head>`);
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

// APP-14: Only the configured platform origin can name a preview. Cache the probe per process,
// including misses, so page traffic doesn't consume the brand endpoint's read budget.
function previewTags(appUrl: string | undefined) {
  const origin = URL.parse(appUrl ?? '');
  if (!origin || !['https:', 'http:'].includes(origin.protocol)) return async () => '';
  const url = new URL('/.agc/brand/preview.png', origin.origin);
  const image = url.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  let expires = 0;
  let tags: Promise<string>;
  return () => {
    if (Date.now() >= expires) {
      expires = Date.now() + 30_000;
      tags = fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(1000) })
        .then((r) => r.status === 200 && r.headers.get('content-type') === 'image/png'
          ? `<meta property="og:image" content="${image}"><meta name="twitter:image" content="${image}"><meta name="twitter:card" content="summary_large_image">`
          : '', () => '');
    }
    return tags;
  };
}

// WEB-1 to WEB-4: route and visibility first, then static files. API routes are already registered.
export function servePages<E extends Env>(app: Hono<E>, root: string, provider: string | undefined, aiTrain = false) {
  const index = readFileSync(join(root, 'index.html'), 'utf8');
  const built = JSON.parse(readFileSync(join(root, assets), 'utf8')) as Bundle;
  const staticFile = serveStatic({ root });
  const imageTags = previewTags(process.env.AGENTCLOUD_APP_URL);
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
      const publicPage = discovery && (provider === 'none' || page.anonymous);
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const render = () => page.html.replaceAll('__PAGE_URL__', () => origin() + encoded);
      // WEB-2: Preserve the previous HTML for the current audience, but don't negotiate Markdown.
      if (page.transactional) return document(c, withHead(publicPage ? render() : index, '<meta name="robots" content="noindex">'), 'text/html');
      if (!publicPage) return document(c, index, 'text/html');
      c.header('Vary', 'Accept');
      c.header('Link', `<${encoded}?format=markdown>; rel="alternate"; type="text/markdown"`);
      const accept = c.req.header('Accept') ?? '';
      const md = quality(accept, 'text/markdown');
      if (c.req.query('format') === 'markdown' || (md > 0 && md >= quality(accept, 'text/html'))) {
        return document(c, page.markdown, 'text/markdown');
      }
      return document(c, withHead(render(), await imageTags()), 'text/html');
    }
    if (file !== assets && file !== 'index.html') {
      const asset = await staticFile(c, async () => {});
      if (asset) {
        // WEB-4: Only Vite's content-hashed directory gets a long cache lifetime.
        if (asset.ok) asset.headers.set('Cache-Control', path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
        return asset;
      }
    }
    return document(c, built.notFound, 'text/html', 404);
  });
}
