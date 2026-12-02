// WEB-1 to WEB-3: this module runs during npm run build, never in the app process or the browser.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { renderToString } from 'react-dom/server';
import { parse } from 'smol-toml';
import Turndown from 'turndown';
import { NotFound, pageFor, pages } from './pages.tsx';

const dist = 'web/dist';
const index = readFileSync(`${dist}/index.html`, 'utf8');
const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : null;
const summary = parse(read('features.toml') ?? '').summary;
const { app } = parse(readFileSync('agentcloud.toml', 'utf8')) as { app: { name: string } };
const agents = read(`${dist}/agents.md`) ?? read('agents.md');
const tags = `<meta name="agent:instructions" content="/llms.txt"><meta name="agent:documentation" content="/${agents === null ? 'llms.txt' : 'agents.md'}">`;
const markdown = new Turndown({ headingStyle: 'atx' }).remove((node) => node.nodeName.toLowerCase() === 'svg');
const html = (body: string, head = '') => index
  .replace('<div id="root"></div>', () => `<div id="root" data-prerendered>${body}</div>`)
  .replace('</head>', () => `${head}</head>`);

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const rendered = pages.map(({ Page, description, ...page }) => {
  const body = renderToString(<Page path={page.path} prerendered />);
  const title = escape(`${page.title} | ${app.name}`);
  const desc = escape(description);
  const transactional = 'transactional' in page;
  const head = `${transactional ? '' : tags}<meta name="description" content="${desc}"><link rel="canonical" href="__PAGE_URL__">`
    + `<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}">`
    + '<meta property="og:url" content="__PAGE_URL__"><meta property="og:type" content="website">';
  return { ...page, transactional,
    html: html(body, head).replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`), markdown: transactional ? '' : `${markdown.turndown(body)}\n` };
});

// WEB-3: list real Vite output, including files copied from web/public, not arbitrary URL prefixes.
const discoveryFiles = ['/robots.txt', '/sitemap.xml', '/llms.txt', ...(agents !== null ? ['/agents.md'] : [])];
const staticPaths = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => '/' + relative(dist, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter((path) =>
    !['/index.html', '/.pages.json'].includes(path)
    && !/^\/(?:\.prerender|\.vite|api|auth|mcp|oauth)(?:\/|$)/.test(path)
    && !path.startsWith('/.well-known/oauth-') && !pageFor(path),
  )
  .map((path) => path.split('/').map(encodeURIComponent).join('/').replaceAll('*', '%2A'))
  .sort();
const fileRules = [...new Set([...discoveryFiles, '/favicon.ico', '/apple-touch-icon.png', ...staticPaths])]
  .map((path) => `Allow: ${path}$\n`).join('') + 'Allow: /.agc/brand/*\n';

function discovery(publicPages: typeof rendered) {
  if (publicPages.length === 0) return null;
  const concrete = publicPages.filter(({ path }) => !path.endsWith('/*'));
  return {
    robots: 'User-agent: *\nContent-Signal: search=yes, ai-input=yes, ai-train=__AI_TRAIN__\n'
      + publicPages.map(({ path }) => path.endsWith('/*') ? `Allow: ${path}\n` : `Allow: ${path}$\nAllow: ${path}?format=markdown$\n`).join('')
      + fileRules + 'Disallow: /\nSitemap: __APP_ORIGIN__/sitemap.xml\n',
    sitemap: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${concrete.map(({ path, lastmod }) => `<url><loc>__APP_ORIGIN__${escape(encodeURI(path))}</loc><lastmod>${lastmod}</lastmod></url>`).join('\n')}\n</urlset>\n`,
    llms: `# ${app.name}\n\n${typeof summary === 'string' ? `> ${summary.trim().replace(/\s+/g, ' ')}\n\n` : ''}## Pages\n\n${concrete.map(({ path, title }) => `- [${title}](${path})`).join('\n')}\n`,
  };
}

// Keep the intermediate representations out of the browser bundle and never serve this file as an asset.
const content = rendered.filter(({ transactional }) => !transactional);
writeFileSync(`${dist}/.pages.json`, JSON.stringify({
  pages: rendered,
  notFound: html(renderToString(<NotFound />)),
  anonymous: discovery(content.filter(({ anonymous }) => anonymous)),
  all: discovery(content),
  agents,
}));
rmSync(`${dist}/.prerender`, { recursive: true });
