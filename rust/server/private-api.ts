import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { EDGE, SESSION, type Env } from './auth.ts';
import { pool } from './db.ts';
import { log } from './log.ts';

// AUTH-9: a fixed upstream and a new header set. Never follow a redirect with a credential.
export async function forwardApi(c: Context<Env>, path: string, body?: unknown) {
  const method = c.req.method;
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Sign in first.' });
  const headers = new Headers();
  if (EDGE || c.env?.mcp) {
    // This request already passed edge sign-in or the MCP tool's authorization and approval. Give it a credential
    // for only this method and path, not a browser session or a bearer token the caller can reuse outside MCP.
    const token = randomBytes(32).toString('base64url');
    await pool.query(`WITH pruned AS (DELETE FROM api_calls WHERE expires_at <= now())
      INSERT INTO api_calls (token_hash, user_id, method, path, via, expires_at)
      VALUES ($1, $2, $3, $4, $5, now() + interval '30 seconds')`,
    [createHash('sha256').update(token).digest('hex'), user.id, method, path, c.get('via')]);
    headers.set('authorization', `Bearer ${token}`);
  } else {
    const token = getCookie(c, SESSION);
    if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) headers.set('cookie', `${SESSION}=${token}`);
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  try {
    const res = await fetch(`${process.env.AGC_SERVICE_API_URL}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
  } catch {
    log.error('private API unavailable');
    return Response.json({ error: { code: 'api_unavailable', message: 'The notes API is temporarily unavailable.' } }, { status: 503 });
  }
}
