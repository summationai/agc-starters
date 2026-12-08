import { log } from './log.ts';

// AUTH-9: fixed upstream and a new header set, not a transparent public proxy. Never follow a redirect with identity.
export async function forwardApi(method: string, path: string, userId: string, body?: unknown, via?: string | null) {
  const headers = new Headers({ 'x-starter-user-id': userId });
  if (via) headers.set('x-starter-via', Buffer.from(via).toString('base64url'));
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
