// The copied MCP tests exercise the real notes API as well as Hono's OAuth and session code.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { resolve } from 'node:path';

export async function startTestApi() {
  const db = new URL(process.env.DATABASE_URL!);
  db.port ||= process.env.PGPORT ?? '5432';
  const command = resolve(process.env.CARGO_TARGET_DIR || 'api/target', 'debug/api');
  const child = spawn(command, [], {
    env: { ...process.env, DATABASE_URL: db.href, PORT: '0', AGENTCLOUD_MIRROR: 'test', AGC_EMAIL_URL: '', AGC_EMAIL_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(5000) }), exit.then(() => { throw new Error('Test API stopped before readiness'); })]);
    process.env.AGC_SERVICE_API_URL = `http://127.0.0.1:${JSON.parse(String(line)).attrs.port}`;
  } catch (error) {
    child.kill();
    throw new Error('Run cargo build --locked --manifest-path api/Cargo.toml before npm test.', { cause: error });
  } finally { lines.close(); child.stdout.resume(); }
  return async () => { child.kill(); await exit; };
}
