// Sign-in through agent.cloud: Google or an email link, no passwords (docs: Sign-in in AGENTS.md).
//   GET  /auth/sign-in    a fresh state in a short cookie, then off to $AGC_AUTH_URL/authorize
//   GET  /auth/callback   check state FIRST, then trade the code (once, within a minute) for the person
//   POST /auth/sign-out   end this session
// Sessions are rows in the database (only a hash of the token is stored) and last a day. Each is rechecked with agent.cloud
// at most once every 5 minutes (SPEC.md AUTH-8).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { pool } from './db.ts';
import { onMirror, required } from './env.ts';
import { log } from './log.ts';

const { AGC_AUTH_URL, AGC_AUTH_TOKEN } = required('AGC_AUTH_URL', 'AGC_AUTH_TOKEN');
// __Host- cookies outside a mirror: apps share the agent.cloud site, and only this app's own host can set one, so a
// neighbour app can't plant a session or a sign-in state here. On a mirror (plain http) the prefix isn't allowed.
const STATE = onMirror ? 'auth_state' : '__Host-auth_state';
export const SESSION = onMirror ? 'session' : '__Host-session';
const RETURN = onMirror ? 'auth_return' : '__Host-auth_return';
// AUTH-1: where to land after signing in: a path on this app only, never another site. `//evil.test` is a host, and a
// browser drops tabs and newlines from a URL, so `/<tab>/evil.test` is one too: refuse control characters and
// backslashes, then keep only what resolves on this app's own origin.
const local = (path: string | undefined) => {
  if (!path || !path.startsWith('/') || /[\u0000-\u001f\u007f\\]/.test(path)) return '/';
  const url = new URL(path, 'https://app.invalid');
  return url.origin === 'https://app.invalid' ? url.pathname + url.search + url.hash : '/';
};
const DAY = 86_400;

// role: 'owner' or 'member' in the app's organization, as agent.cloud says at sign-in (or the edge's x-agc-user-role).
export interface User { id: string; email: string | null; name: string | null; role?: string | null }
// via: the agent a request came through (AMCP-4, AMCP-7), set only for a tool call the MCP module runs in-process; a
// request from the network never has one. Bindings.mcp is how that call names its person: c.env is never the network's.
export type Env = { Bindings: { mcp?: { user: User; via: string } }; Variables: { user: User | null; via: string | null } };

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
// Byte lengths, not string lengths: timingSafeEqual throws on unequal buffers, and 'é' is one character but two bytes.
const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const cookie = { httpOnly: true, sameSite: 'Lax', secure: !onMirror, path: '/' } as const;

// AUTH-5: on a target with its own sign-in ([auth] provider = "edge"), the target's gate signs people in before a request
// reaches this app and says who it is in two headers; the app trusts them (its pods are reachable only through the gate)
// and keeps no session of its own. A user's id is fixed by their email. AGC_EDGE_DEV_USER stands in on mirrors and in
// rehearsals, where no gate runs; production never has it.
export const EDGE = process.env.AGC_AUTH_PROVIDER === 'edge';
const DEV_USER = process.env.AGC_EDGE_DEV_USER ?? '';
const idOf = (email: string) => { const h = createHash('sha256').update(`agc-edge:${email}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
async function edgeUser(c: Context<Env>): Promise<User | null> {
  const email = (c.req.header('x-agc-user-email') ?? DEV_USER).trim().toLowerCase();
  if (!email) return null;
  const name = (c.req.header('x-agc-user-name') ?? '').trim() || null;
  const role = c.req.header('x-agc-user-role') === 'owner' ? 'owner' : 'member';
  const id = idOf(email);
  await pool.query(
    `INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET name = coalesce(EXCLUDED.name, users.name), role = EXCLUDED.role, last_seen_at = now()`, [id, email, name, role]);
  return { id, email, name, role };
}

// AUTH-8: is this session still let in? Asked of agent.cloud at most once every 5 minutes per session, with when the
// session began (x-agc-session-start), so agent.cloud judges this session and not just the person: one from before a
// cutoff stays refused even after they sign in again. A 2xx keeps it. A timeout, a 5xx or a network error keeps it too,
// since an outage of agent.cloud must never sign everyone out; the attempt still counts, so it's asked again in 5 minutes.
// Every other answer ends it: a 404, a 401 (a bad or stale AGC_AUTH_TOKEN must not keep sessions forever), a 400, a 403,
// a 429, and a redirect, which is never followed. A failure of this app's own database is never agent.cloud not answering.
// The session row's checked_at says where it stands: when agent.cloud last kept it (never, for a new one, counts as when
// it began); 'infinity' while a recheck is under way; '-infinity' once refused, if it couldn't be deleted. A recheck is
// claimed by setting 'infinity', so the session lets no one in until an answer that keeps it is written: a refusal, or an
// answer this app fails to write, leaves it refused for good (they sign in again). A request that comes while this process
// is asking waits for the same answer; one in another process waits for the answer to be written (settled).
const asking = new Map<string, Promise<boolean>>(); // session token hash → the recheck under way

async function recheck(key: string, userId: string, started: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE sessions SET checked_at = 'infinity' WHERE token_hash = $1 AND expires_at > now()
       AND coalesce(checked_at, expires_at - interval '1 day') <= now() - interval '5 minutes' AND checked_at IS DISTINCT FROM '-infinity'`, [key]);
  if (!rowCount) return settled(key); // another request or process is asking, or just answered
  let status: number | null = null;
  let role: unknown; // AMCP-6: a 2xx's user.role, when it says one, replaces the stored role
  try {
    const res = await fetch(`${AGC_AUTH_URL}/users/${encodeURIComponent(userId)}`, {
      redirect: 'manual', signal: AbortSignal.timeout(5_000),
      headers: { authorization: `Bearer ${AGC_AUTH_TOKEN}`, 'x-agc-session-start': String(started) },
    });
    status = res.status;
    if (status >= 200 && status < 300) {
      const j = await res.json().catch(() => null) as { user?: unknown } | null;
      if (j?.user && typeof j.user === 'object' && 'role' in j.user) role = (j.user as { role?: unknown }).role;
    } else await res.body?.cancel().catch(() => {});
  } catch (e) {
    log.warn('session recheck unanswered, keeping the session', { user: userId, error: (e as Error).name });
  }
  if (status === null || status >= 500 || (status >= 200 && status < 300)) {
    if (status !== null && status >= 500) log.warn('session recheck unanswered, keeping the session', { user: userId, status });
    if (role !== undefined) await pool.query('UPDATE users SET role = $2 WHERE id = $1', [userId, role === 'owner' || role === 'member' ? role : null]);
    // Publish freshness only once the new role is stored; a failed write must not extend the old role.
    await pool.query('UPDATE sessions SET checked_at = now() WHERE token_hash = $1', [key]);
    return true;
  }
  // Ended before anyone waiting hears it, so no request after this one finds the session. If it can't be deleted, it's
  // marked refused; if that fails too, the claim's 'infinity' stays, which lets no one in either.
  log.info('session ended: agent.cloud no longer lets this person in', { user: userId, status });
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [key])
    .catch(() => pool.query("UPDATE sessions SET checked_at = '-infinity' WHERE token_hash = $1", [key]))
    .catch((e) => log.error('session refused, and left as claimed', { user: userId, code: (e as { code?: string }).code }));
  return false;
}

// Another process's recheck of this session: let in once it writes an answer that keeps the session; refused if the
// session is gone or refused, or if no answer is written within 6 seconds (its ask times out in 5).
async function settled(key: string): Promise<boolean> {
  for (const until = Date.now() + 6_000; ;) {
    const { rows: [row] } = await pool.query<{ asking: boolean; refused: boolean }>(
      `SELECT checked_at = 'infinity' AS asking, checked_at = '-infinity' AS refused FROM sessions WHERE token_hash = $1 AND expires_at > now()`, [key]);
    if (!row || row.refused) return false;
    if (!row.asking) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

function stillLetIn(key: string, userId: string, started: number): Promise<boolean> {
  let pending = asking.get(key);
  if (!pending) {
    pending = recheck(key, userId, started).finally(() => asking.delete(key));
    asking.set(key, pending);
  }
  return pending;
}

// Who's signed in, for every request: their session cookie, if it's live.
export const session: MiddlewareHandler<Env> = async (c, next) => {
  // AMCP-4: a tool call the MCP module runs in-process carries its person; nothing else is asked.
  const agent = (c.env as Env['Bindings'] | undefined)?.mcp;
  c.set('via', agent?.via ?? null);
  if (agent) {
    c.set('user', agent.user);
    return next();
  }
  if (EDGE) {
    c.set('user', await edgeUser(c));
    return next();
  }
  const token = getCookie(c, SESSION);
  c.set('user', null);
  if (token) {
    const key = hash(token);
    const { rows } = await pool.query<User & { expires_at: Date; due: boolean }>(
      `SELECT u.id, u.email, u.name, u.role, s.expires_at,
         s.checked_at = 'infinity' OR coalesce(s.checked_at, s.expires_at - interval '1 day') <= now() - interval '5 minutes' AS due
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND s.checked_at IS DISTINCT FROM '-infinity'`, [key]);
    const row = rows[0];
    // A session began a day before it expires (the callback makes each one last a day).
    const ended = row && (row.due || asking.has(key)) && !(await stillLetIn(key, row.id, row.expires_at.getTime() - DAY * 1000));
    // A recheck may have changed the role (AMCP-6), so a session that was due reads it again.
    const role = row && !ended && row.due ? (await pool.query<{ role: string | null }>('SELECT role FROM users WHERE id = $1', [row.id])).rows[0]?.role ?? null : row?.role;
    if (row && !ended) c.set('user', { id: row.id, email: row.email, name: row.name, role });
  }
  await next();
};

export function signIn(app: Hono<Env>) {
  app.get('/auth/sign-in', (c) => {
    if (EDGE) return c.redirect('/'); // AUTH-5: the target's gate already signed them in
    const state = randomBytes(24).toString('base64url');
    setCookie(c, STATE, state, { ...cookie, maxAge: 600 });
    setCookie(c, RETURN, local(c.req.query('return_to')), { ...cookie, maxAge: 600 });
    return c.redirect(`${AGC_AUTH_URL}/authorize?state=${state}`);
  });

  app.get('/auth/callback', async (c) => {
    // State first: it's what stops someone else's code from signing this person in to the wrong account.
    const expected = getCookie(c, STATE) ?? '';
    const state = c.req.query('state') ?? '';
    const back = local(getCookie(c, RETURN));
    deleteCookie(c, STATE, { path: '/', secure: !onMirror });
    deleteCookie(c, RETURN, { path: '/', secure: !onMirror });
    if (!expected || !same(state, expected)) return c.text('Sign-in expired. Try again.', 400);
    const res = await fetch(`${AGC_AUTH_URL}/token`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${AGC_AUTH_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ code: c.req.query('code') ?? '' }),
    });
    if (!res.ok) {
      log.warn('sign-in code refused', { status: res.status });
      return c.text('Sign-in failed. Try again.', 400);
    }
    const { user } = (await res.json()) as { user: User };
    await pool.query(
      `INSERT INTO users (id, email, name, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET email = coalesce(EXCLUDED.email, users.email), name = coalesce(EXCLUDED.name, users.name), role = EXCLUDED.role, last_seen_at = now()`,
      [user.id, user.email, user.name, user.role === 'owner' ? 'owner' : user.role === 'member' ? 'member' : null]);
    const token = randomBytes(32).toString('base64url');
    await pool.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [hash(token), user.id]);
    setCookie(c, SESSION, token, { ...cookie, maxAge: DAY });
    log.info('signed in', { user: user.id });
    return c.redirect(back);
  });

  app.post('/auth/sign-out', async (c: Context<Env>) => {
    if (EDGE) return c.json({ ok: true }); // AUTH-5: signing out is the target's sign-in's, not this app's
    const token = getCookie(c, SESSION);
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hash(token)]);
    deleteCookie(c, SESSION, { path: '/', secure: !onMirror });
    return c.json({ ok: true });
  });
}
