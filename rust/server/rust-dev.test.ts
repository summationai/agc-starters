import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('PSVC-17: a save while the private API drains does not start a second replacement', { skip: process.platform === 'win32' }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'starter-rust-dev-'));
  await mkdir(join(cwd, 'api/src'), { recursive: true });
  await mkdir(join(cwd, 'api/target/debug'), { recursive: true });
  await writeFile(join(cwd, 'cargo'), '#!/bin/sh\necho build\n', { mode: 0o755 });
  await writeFile(join(cwd, 'api/target/debug/api'), `#!/usr/bin/env node
    const { existsSync } = require('node:fs');
    process.on('SIGTERM', () => {
      console.log('draining');
      setInterval(() => { if (existsSync('release')) process.exit(0); }, 20);
    });
    console.log('ready');
    setInterval(() => {}, 1000);
  `, { mode: 0o755 });
  const supervisor = spawn(process.execPath, [fileURLToPath(new URL('rust-dev.ts', import.meta.url)), 'api'], {
    cwd, env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, CARGO_TARGET_DIR: 'api/target' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(supervisor, 'exit');
  let out = '';
  supervisor.stdout.on('data', (chunk) => { out += chunk; });
  const until = async (text: string) => {
    for (let i = 0; i < 250 && !out.includes(text); i++) await pause(20);
    assert.ok(out.includes(text), out);
  };
  const source = join(cwd, 'api/src/lib.rs');
  const release = join(cwd, 'release');
  try {
    await until('ready\n');
    await writeFile(source, '// first save');
    await until('draining\n');
    await writeFile(source, '// second save');
    await pause(350); // longer than the save debounce, while the old process is still held
    await writeFile(release, '');
    await until('draining\nbuild\nready\n');
    assert.deepEqual(out.trim().split('\n'), ['ready', 'build', 'draining', 'build', 'ready']);
  } finally {
    await writeFile(release, '');
    supervisor.kill();
    await exited;
    await rm(cwd, { recursive: true, force: true });
  }
});
