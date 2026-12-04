// PSVC-17: the mirror runs this from the starter root, after agc's offline Cargo build.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';

const bin = process.argv[2];
if (bin !== 'api' && bin !== 'jobs') throw new Error('Expected api or jobs');
const executable = resolve(process.env.CARGO_TARGET_DIR || 'api/target', 'debug', bin);
const args = ['build', '--locked', '--offline', '--manifest-path', 'api/Cargo.toml', '--bin', bin];
const env = { ...process.env, SQLX_OFFLINE: 'true' };
let child: ChildProcess;
let timer: NodeJS.Timeout;
let replacing = false;
let pending = false;
let stopping = false;

function build() {
  return spawnSync('cargo', args, { stdio: 'inherit', env }).status === 0;
}
function launch() {
  child = spawn(executable, [], { stdio: 'inherit' });
  child.once('exit', (code) => { if (!replacing) process.exit(code ?? 1); });
}
if (!existsSync(executable) && !build()) process.exit(1);
launch();
const watcher = watch('api/src', { recursive: true }, (_event, file) => {
  if (!file?.endsWith('.rs') || (file.startsWith('bin/') && file !== `bin/${bin}.rs`)) return;
  clearTimeout(timer);
  timer = setTimeout(reload, 100);
});
async function reload() {
  if (replacing) { pending = true; return; }
  if (!build()) return; // keep the last good process if a save doesn't compile
  replacing = true;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  if (stopping) return;
  if (pending) { pending = false; build(); } // include saves made while the old process drained
  replacing = false;
  launch();
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => {
  stopping = true;
  watcher.close();
  clearTimeout(timer);
  if (!replacing) child.kill(sig);
});
