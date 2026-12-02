// Production: the API (app.ts) and the built UI (web/dist) on one port. On SIGTERM it stops taking connections,
// finishes the requests in flight, and exits well inside the 30 seconds agent.cloud gives it.
import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { app } from './app.ts';
import { pool } from './db.ts';
import { required } from './env.ts';
import { log } from './log.ts';
import { servePages } from './pages.ts';

const { PORT } = required('PORT');
const manifest = parse(readFileSync('agentcloud.toml', 'utf8')) as { auth?: { provider?: string }; discovery?: { ai_train?: boolean } };
const runtimeProvider = process.env.AGC_AUTH_PROVIDER;
const provider = runtimeProvider === 'edge' || manifest.auth?.provider === 'edge' ? 'edge'
  : runtimeProvider === 'none' ? 'none' : manifest.auth?.provider;
servePages(app, 'web/dist', provider, manifest.discovery?.ai_train === true);

const server = serve({ fetch: app.fetch, port: Number(PORT), hostname: '0.0.0.0' }, () => log.info('listening', { port: Number(PORT) }));

process.on('SIGTERM', () => {
  log.info('shutting down');
  setTimeout(() => process.exit(0), 20_000).unref(); // never outlive the platform's grace period
  server.close(async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  });
  if ('closeIdleConnections' in server) (server as { closeIdleConnections: () => void }).closeIdleConnections();
});
