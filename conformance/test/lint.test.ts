// The linter on a minimal stack that follows the rules, and on copies of it that each break one.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lint } from '../lint/index.ts';
import { readStack } from '../lib/stack.ts';

const GOOD = join(import.meta.dirname, 'fixtures', 'node-good');
const temps: string[] = [];
after(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

// A copy outside the repo (so shipped files come from a walk, not git), changed by `change`.
async function broken(change: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'agc-lint-'));
  temps.push(dir);
  cpSync(GOOD, dir, { recursive: true });
  change(dir);
  return readStack(dir);
}
const outcome = (name: string, s: Awaited<ReturnType<typeof readStack>>, rule?: string) => {
  const r = lint[name]!(s);
  return rule ? (r.perRule?.[rule] ?? r).outcome : r.outcome;
};

test('DOC-17, RFR-10: every shipped guide names server-errors and says to reject wrong JSON types, missing fields and non-nullable fields set to null', () => {
  for (const stack of ['typescript', 'python', 'rust']) {
    const guide = readFileSync(join(import.meta.dirname, '../..', stack, 'AGENTS.md'), 'utf8');
    const line = guide.split('\n').find((l) => l.includes('`server-errors`, "Requests fail with server errors, most on <METHOD> <path>"'));
    assert.ok(line, `${stack}: missing the review rule and title`);
    assert.match(line, /Validate the decoded JSON shape before using its fields/);
    assert.ok(line.includes('Validate the type of the body and of each field before using them; return 400 for any mismatch.'), stack);
    assert.ok(line.includes('Reject explicit `null` for non-nullable fields with 400.'), stack);
    assert.ok(line.includes('Reject an empty object (`{}`) with 400 when the route requires fields.'), stack);
    assert.ok(line.includes('Reject an array where the route expects an object, and an object where it expects an array; return 400 and test the mismatch.'), stack);
    assert.ok(line.includes('`POST /api/notes {title: 42} -> 400`'), stack);
    assert.ok(line.includes('`POST /api/notes {title: null} -> 400`'), stack);
    assert.ok(line.includes("Run `agc check` and fix any 5xx it or the ship's rehearsal names before shipping."), stack);
  }
});

const FRESH_ERROR_GUIDANCE = "Exercise the failing path in a smoke flow and verify it writes a fresh error line; don't rely on a startup error.";

test('DOC-18, RFR-10: every shipped guide names silent-errors, distinguishes events and tells builders to verify a fresh error log', () => {
  for (const stack of ['typescript', 'python', 'rust']) {
    const guide = readFileSync(join(import.meta.dirname, '../..', stack, 'AGENTS.md'), 'utf8');
    const line = guide.split('\n').find((l) => l.includes('`silent-errors`, "Server errors happen, but nothing is logged"'));
    assert.ok(line, `${stack}: missing the review rule and title`);
    assert.match(line, /Reject invalid sign-in state with a 4xx, and log real 5xx failures in sign-in handlers before responding/, stack);
    assert.ok(line.includes('A workflow event (`"agc":"event"`) goes to the event stream, not the error log; write a separate error log even when the failure also emits an event.'), stack);
    assert.ok(line.includes(FRESH_ERROR_GUIDANCE), `${stack}: missing fresh error guidance on the review rule's line`);
  }
});

test('DOC-18: the linter rejects fresh error guidance missing from the review rule’s line', async () => {
  for (const replacement of ['', `\n\n${FRESH_ERROR_GUIDANCE}`]) {
    const s = await broken((d) => {
      const guide = join(d, 'AGENTS.md');
      writeFileSync(guide, readFileSync(guide, 'utf8').replace(FRESH_ERROR_GUIDANCE, () => replacement));
    });
    const result = lint['LINT:agents-md']!(s);
    assert.equal(result.outcome, 'fail');
    assert.match(result.evidence, /verify a fresh error line on the silent-errors line \(DOC-18\)/);
  }
});

test('DOC-10, RFR-10: every starter explains how to prevent crashes and clean exits', () => {
  for (const stack of ['typescript', 'python', 'rust']) {
    const guide = readFileSync(join(import.meta.dirname, '../..', stack, 'AGENTS.md'), 'utf8');
    const line = guide.split('\n').find((l) => l.includes('`restarts` ("The app restarts unexpectedly")'));
    assert.ok(line, `${stack}: missing the review rule and title`);
    assert.match(line, /Catch and log errors inside background callbacks, and exercise those paths in smoke checks/, stack);
    assert.ok(line.includes('Keep web and worker commands in the foreground: even exit status 0 causes a restart in production.'), stack);
    assert.ok(line.includes('Keep the health endpoint fast and independent of external calls. Exercise it and requests made by a rehearsal verification hook in smoke checks.'), stack);
  }
});

test('the fixture passes every lint rule', async () => {
  const s = await readStack(GOOD);
  for (const [name, check] of Object.entries(lint)) {
    const r = check(s);
    assert.equal(r.outcome, 'pass', `${name}: ${r.evidence}`);
    for (const [rule, v] of Object.entries(r.perRule ?? {})) assert.equal(v.outcome, 'pass', `${name} ${rule}: ${v.evidence}`);
  }
});

test('JOB-4: every shipped worker defaults to an hourly idle poll', async () => {
  for (const stack of ['typescript', 'python', 'rust']) {
    const result = lint['LINT:jobs-idle-default']!(await readStack(join(import.meta.dirname, '../..', stack)));
    assert.equal(result.outcome, 'pass', `${stack}: ${result.evidence}`);
  }
});

test('JOB-4: LINT:jobs-idle-default rejects the old ten-minute fallback', async () => {
  const stack = await broken((dir) => {
    const path = join(dir, 'server/worker.ts');
    writeFileSync(path, readFileSync(path, 'utf8').replace('?? 3600', '?? 600'));
  });
  const result = lint['LINT:jobs-idle-default']!(stack);
  assert.equal(result.outcome, 'fail');
  assert.match(result.evidence, /server\/worker\.ts must default WORKER_IDLE_MAX_SECONDS to 3,600 s/);
});

test('RFR-10: both starter guides name no-checks and how to avoid it after a migration failure or before a re-release', () => {
  for (const stack of ['typescript', 'python']) {
    const guide = readFileSync(join(import.meta.dirname, '../..', stack, 'AGENTS.md'), 'utf8');
    const line = guide.split('\n').find((l) => l.includes('`no-checks`, "Releases go live with nothing checked"'));
    assert.ok(line, `${stack}: missing the no-checks rule and its review title`);
    assert.match(line, /A green test suite, `\[\[verify\]\]`, and a health check don't count as release checks\./);
    assert.match(line, /add them before starting `agc ship`, even if `agc check` exits 0/);
    assert.match(line, /A smoke flow with `steps = \[\]` doesn't count either: add a request and its expected status, such as `GET \/api\/notes -> 200`/);
    assert.match(line, /fix it, add any missing checks, and rerun `agc check` before shipping/, `${stack}: missing the advice for failed migrations`);
    assert.match(line, /ship a build with checks first, so the re-release doesn't reuse an unchecked build/, `${stack}: missing the advice for re-releases`);
  }
});

test('DOC-8, RFR-10: all starter guides pass LINT:agents-md with the idle-copy handoff advice', async () => {
  for (const stack of ['typescript', 'python', 'rust']) {
    const result = lint['LINT:agents-md']!(await readStack(join(import.meta.dirname, '../..', stack)));
    assert.equal(result.outcome, 'pass', `${stack}: ${result.evidence}`);
  }
});

test('DOC-8: LINT:agents-md rejects missing idle-copy handoff advice or missing deletion safeguards', async () => {
  for (const clause of ['Before leaving or handing off the app, even if nothing shipped', '`agc status`', "you're responsible for", 'have confirmed nobody needs']) {
    const stack = await broken((dir) => {
      const path = join(dir, 'AGENTS.md');
      const guide = readFileSync(path, 'utf8');
      assert.ok(guide.includes(clause));
      writeFileSync(path, guide.replace(clause, ''));
    });
    const result = lint['LINT:agents-md']!(stack);
    assert.equal(result.outcome, 'fail', clause);
    assert.match(result.evidence, /safely retire copies at handoff.*DOC-8/, clause);
  }
});

test('DOC-8: LINT:agents-md rejects missing idle-copy advice after a failed migration', async () => {
  const stack = await broken((dir) => {
    const path = join(dir, 'AGENTS.md');
    const guide = readFileSync(path, 'utf8');
    writeFileSync(path, guide.replace('after a failed migration, read any idle-copy warnings from `agc check` or `agc ship`', ''));
  });
  const result = lint['LINT:agents-md']!(stack);
  assert.equal(result.outcome, 'fail');
  assert.match(result.evidence, /after a failed migration.*DOC-8/);
});

test('DOC-8: LINT:agents-md rejects missing idle-copy advice after a startup failure', async () => {
  const stack = await broken((dir) => {
    const path = join(dir, 'AGENTS.md');
    const guide = readFileSync(path, 'utf8');
    writeFileSync(path, guide.split("Do the same if `agc check` says the mirror needs a restart or `agc ship` says the app didn't start in rehearsal.").join(''));
  });
  const result = lint['LINT:agents-md']!(stack);
  assert.equal(result.outcome, 'fail');
  assert.match(result.evidence, /rehearsal startup failure.*DOC-8/);
});

test('each broken copy fails the rule it breaks', async () => {
  assert.equal(outcome('LINT:seed', await broken((d) => rmSync(join(d, 'seed.sql')))), 'fail', 'seed declared but missing');
  assert.equal(outcome('LINT:seed', await broken((d) => writeFileSync(join(d, 'seed.sql'), readFileSync(join(GOOD, 'seed.sql'), 'utf8').replace(/ON CONFLICT DO NOTHING;\s*$/, ';')))), 'fail', 'an insert without ON CONFLICT');
  assert.equal(outcome('LINT:seed', await broken((d) => writeFileSync(join(d, 'seed.sql'), 'CREATE TABLE extra (id int);\n' + readFileSync(join(GOOD, 'seed.sql'), 'utf8')))), 'fail', 'DDL in a seed');
  assert.equal(outcome('LINT:no-dockerfile', await broken((d) => writeFileSync(join(d, 'Dockerfile'), 'FROM node:24\n'))), 'fail');
  assert.equal(outcome('LINT:no-passwords', await broken((d) => writeFileSync(join(d, 'server', 'auth.ts'), "import bcrypt from 'bcrypt';\nexport const check = (password: string) => bcrypt.compare(password, '');\n"))), 'fail');
  assert.equal(outcome('LINT:no-cors', await broken((d) => writeFileSync(join(d, 'server', 'cors.ts'), "import { cors } from 'hono/cors';\n"))), 'fail');
  assert.equal(outcome('LINT:db-config', await broken((d) => writeFileSync(join(d, 'server', 'db.ts'), 'export const ssl = { rejectUnauthorized: false };\n'))), 'fail');
  assert.equal(outcome('LINT:secrets', await broken((d) => writeFileSync(join(d, 'server', 'key.ts'), `export const k = '${['sk', 'live', 'x'.repeat(24)].join('_')}';\n`))), 'fail');
  assert.equal(outcome('LINT:secrets', await broken((d) => writeFileSync(join(d, 'server', 'token.ts'), `export const t = '${['agc', 'oa_', 'x'.repeat(16)].join('')}';\n`))), 'fail', 'an agent.cloud token shape, as control scans today');
  assert.equal(outcome('LINT:secrets', await broken((d) => writeFileSync(join(d, '.env'), 'X=1\n'))), 'fail');
  assert.equal(outcome('LINT:no-migrator', await broken((d) => writeFileSync(join(d, 'package.json'), '{ "name": "starter", "dependencies": { "prisma": "^6" } }\n'))), 'fail');
  assert.equal(outcome('LINT:no-migrator', await broken((d) => writeFileSync(join(d, 'server', 'olap.py'), "duck.execute('CREATE TABLE t AS SELECT 1')\n"))), 'pass', 'in-process DuckDB DDL is fine');
  assert.equal(outcome('LINT:uuid-keys', await broken((d) => writeFileSync(join(d, 'migrations', '0001_init.sql'), readFileSync(join(GOOD, 'migrations', '0001_init.sql'), 'utf8').replace('users (id uuid', 'users (id bigserial')))), 'fail');
  assert.equal(outcome('LINT:migrations', await broken((d) => writeFileSync(join(d, 'migrations', 'Init.sql'), 'SELECT 1;\n')), 'DATA-2'), 'fail', 'a misnamed migration');
  assert.equal(outcome('LINT:migrations', await broken((d) => writeFileSync(join(d, 'migrations', '0001_init.sql'), readFileSync(join(GOOD, 'migrations', '0001_init.sql'), 'utf8').replace(/COMMENT ON TABLE users[^\n]*\n/, ''))), 'APP-1'), 'fail', 'users not declared kept');
  assert.equal(outcome('LINT:manifest', await broken((d) => writeFileSync(join(d, 'agentcloud.toml'), readFileSync(join(GOOD, 'agentcloud.toml'), 'utf8').replace('health = "/api/health"', 'health = "/healthz"'))), 'MAN-3'), 'fail');
  assert.equal(outcome('LINT:checks', await broken((d) => writeFileSync(join(d, 'agentcloud.toml'), readFileSync(join(GOOD, 'agentcloud.toml'), 'utf8').replace('"SIGN IN racer-{run}@example.test",', ''))), 'CHK-1'), 'fail', 'no SIGN IN');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), '# agent.cloud: how to work on this app\n'))), 'fail');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*Business logic:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-3: no word on triggers');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A lake call:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-14: no word on lake timeouts');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A scheduled job on a lake app:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-15: no word on AGC_RUN in rehearsals');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/## Talking to your person\n\n[^\n]*\n/, '')))), 'fail', 'DOC-16: no word on talking to the person');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(", when its `next` says to get their yes (a brought app's port plan)", '')))), 'fail', 'DOC-16: no word on the port plan\u2019s yes');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', or when their request leaves a choice open', '')))), 'fail', 'DOC-16: no word on a choice the request leaves open');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/## Say what you're doing\n\n[^\n]*\n/, '')))), 'fail', 'DOC-4: no word on agc now');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A foreign key:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-5: no word on indexing foreign keys');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "No index on <table>(<columns>)"', '')))), 'fail', 'DOC-5: the finding\u2019s title left out');
  for (const clause of ['valid ', ' with no `WHERE`', 'led by ', ' in order', ' as key columns', ', not `INCLUDE` columns']) {
    const s = await broken((d) => {
      const guide = join(d, 'AGENTS.md');
      writeFileSync(guide, readFileSync(guide, 'utf8').replace(/^- \*\*A foreign key:\*\*.*$/m, (line) => line.replace(clause, '')));
    });
    assert.equal(lint['LINT:agents-md']!(s).evidence, 'AGENTS.md doesn’t explain which indexes cover foreign keys (DOC-5)', `DOC-5: omission of ${clause.trim()}`);
  }
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/ A table that links two others needs one for each:[^.]*\./, '')))), 'fail', 'DOC-5: no word on a link table\u2019s second key');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('CREATE INDEX ON public.note_tags', 'CREATE INDEX ON note_tags')))), 'fail', 'DOC-5: the example must name the schema');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A primary key on every table:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-6: no word on primary keys');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "Table <name> has no primary key"', '')))), 'fail', 'DOC-6: the finding\u2019s title left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/ A partitioned table \([^)]+\) needs one[^.]*\./, '')))), 'fail', 'DOC-6: no word on a partitioned table\u2019s key (agent.cloud\u2019s no-primary-key cycle 2)');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*Admin routes answer only an admin\.\*\*[^\n]*\n/, '')))), 'fail', 'DOC-7: no word on admin routes');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', `/manage` or `/dashboard`', '')))), 'fail', 'DOC-7: a path family left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(' `/_debug`,', '')))), 'fail', 'DOC-7: /_debug left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(' The UI\'s page counts too: answer 404 on these paths unless the app has a page there.', '')))), 'fail', 'DOC-7: no word on the UI\u2019s page');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('whose first step, before any', 'whose step, before any')))), 'fail', 'DOC-7: only a flow\u2019s first step proves it');
  for (const clause of ['`HEAD` and `OPTIONS` their own proofs', 'a whole segment of digits', '`/admin/v1` doesn\'t cover `/admin/v2`', 'a 2xx counts even with no body', 'Keep those methods behind the same admin check', 'Check automatic `HEAD` and `OPTIONS` on nested admin routes too', 'Name a concrete `GET`, `HEAD` or `OPTIONS` path in a smoke flow']) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(clause, '')))), 'fail', `DOC-7: omission of ${clause}`);
  }
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/^Once a mirror's work[^\n]*\n/m, '')))), 'fail', 'DOC-8: no word on deleting copies');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "Copy <name> has been idle for over a week"', '')))), 'fail', 'DOC-8: the finding\u2019s title left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('files a copy unused for over a week', 'files a copy made over a week ago')))), 'fail', 'DOC-8: the review reads last use, not when a copy was made');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/ `agc up` names a mirror after the git branch[^.]*\./, '')))), 'fail', 'DOC-8: no word on a copy per git branch');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/ When a release goes live, `agc ship`[^\n]*/, '')))), 'fail', 'DOC-8: no word on the copy named at live');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A lake connection\*\*[^\n]*\n/, '')))), 'fail', 'DOC-9: no word on /api/status');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*Crashes:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-10: no word on restarts');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(' ("The app restarts unexpectedly")', '')))), 'fail', 'DOC-10: the finding title is required');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*Bad input:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-17: no word on server errors');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', most on <METHOD> <path>', '')))), 'fail', 'DOC-17: the finding\u2019s title left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*Server errors:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-18: no word on logging server errors');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "Server errors happen, but nothing is logged"', '')))), 'fail', 'DOC-18: the finding\u2019s title left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- Every route answers[^\n]*\n/, '')))), 'fail', 'DOC-11: no word on slow routes');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "<METHOD> <path> is slow"', '')))), 'fail', 'DOC-11: the finding\u2019s title left out');
  for (const [cut, what] of [[/ rather than one per row/, 'a query per row'], [/, index what it filters and joins by/, 'an index'], [/, and put an outside call in a job rather than make the person wait on it/, 'outside calls']] as const) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(cut, '')))), 'fail', `DOC-11: no word on ${what}`);
  }
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('a serial smoke step with realistic data', 'another check')))), 'fail', 'DOC-11: no realistic serial smoke baseline');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('measure time spent waiting for database connections or locks, and shorten transactions that hold locks', 'investigate')))), 'fail', 'DOC-11: no advice for diagnosing contention');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('Test the same route in multiple parallel smoke steps with realistic inputs, and investigate repeated slow responses even when each batch has fast ones.', '')))), 'fail', 'DOC-11: no guidance for repeated slow responses');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('For routes with numeric IDs, include different test IDs in those batches, such as `/api/orders/12` and `/api/orders/34`: the early warning groups their paths by digit runs, as the review does.', '')))), 'fail', 'DOC-11: no guidance for numeric ID routes');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('Use a captured numeric ID such as `/api/orders/{order.id}` in one batch and another ID in the next to test the route with realistic data.', '')))), 'fail', 'DOC-11: no guidance for captured numeric IDs');
  for (const part of ['Reuse the same captured slug', 'Exercise a written fixture path and a captured slug', 'Across smoke flows, test the same fixture slug as a written path and as a captured value', 'fix the bottleneck before shipping']) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(part, '')))), 'fail', `DOC-11: missing captured slug guidance: ${part}`);
  }
  for (const part of ['Exercise sign-in in a `SIGN IN` smoke step', 'with a warm database, time the code exchange and database work separately']) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(part, '')))), 'fail', `DOC-11: no sign-in guidance on ${part}`);
  }
  for (const phrase of ['`unindexed-id`', '"No index on <table>.<column>"', 'named `id` or ending in `_id`', "isn't part of a foreign key", 'first key column of a valid index', "`PRIMARY KEY (tenant_id, sandbox_id)` doesn't lead with `sandbox_id`", '`CREATE INDEX ON sales.orders (sandbox_id);` in a migration', "Use the table's schema in the index statement", 'valid partial, primary-key or unique index', 'an expression, a later key column or an `INCLUDE` column', 'Add the index in the same migration that adds the ID column.', "Fix any warning from `agc migrate`, `agc check` or the ship's rehearsal before shipping.", 'create the index on the partitioned root so existing and future partitions get it', 'small mirror', '`EXPLAIN`', '`Index Scan`', '`Seq Scan`', '**Lookup indexes:**']) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(phrase, '')))), 'fail', `DOC-11: lookup-index guidance omits ${phrase}`);
  }
  const misplacedPlan = await broken((d) => {
    const guide = join(d, 'AGENTS.md');
    writeFileSync(guide, readFileSync(guide, 'utf8').replace(' On a small mirror, prefix', '\n\nOn a small mirror, prefix'));
  });
  assert.equal(lint['LINT:agents-md']!(misplacedPlan).evidence, 'AGENTS.md must explain how to check index use with EXPLAIN on a small mirror (DOC-11)', 'DOC-11: EXPLAIN advice outside the lookup-index bullet does not count');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A table that only grows:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-12: no word on tables that only grow');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(', "Table <name> grows and nothing deletes from it"', '')))), 'fail', 'DOC-12: the finding\u2019s title left out');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/A foreign key's `ON DELETE CASCADE` doesn't count[^.]*\./, '')))), 'fail', 'DOC-12: no word on cascades');
  for (const phrase of ['including its schema outside `public`', "Cleanup only in tests, fixtures or seeds doesn't count", 'A one-off `DELETE` or `TRUNCATE` in a migration does not replace recurring cleanup.', "A migration's anonymous `DO` block also runs only once; put recurring cleanup in a scheduled job instead.", 'For pg_cron, put the cleanup in the literal `command` SQL, not the job name or database.', 'schedule the drop or detach of expired partitions in shipped code', 'Put recurring retention on the partitioned parent rather than adding a separate delete for every child partition.', 'If you detach a partition and keep it as a standalone table, give it its own retention or declare it kept.']) {
    assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').split(phrase).join('')))), 'fail', `DOC-12: missing ${phrase}`);
  }
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(/- \*\*A lake query:\*\*[^\n]*\n/, '')))), 'fail', 'DOC-13: no line for lake-unbounded-query');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace(' ("Lake queries read more than they need")', '')))), 'fail', 'DOC-13: the lake line without its title');
  assert.equal(outcome('LINT:agents-md', await broken((d) => writeFileSync(join(d, 'AGENTS.md'), readFileSync(join(GOOD, 'AGENTS.md'), 'utf8').replace('bound the same date partition column on both sides in every `OR` branch', 'mention a date column')))), 'fail', 'DOC-13: a date mention is not a bound');
  assert.equal(outcome('LINT:descriptor', await broken((d) => writeFileSync(join(d, 'server', 'health.ts'), "export const a = { status: 'ok' }; export const b = { status: 'ok' };\n"))), 'fail', 'find occurs twice');
  assert.equal(outcome('LINT:fixed-values', await broken((d) => writeFileSync(join(d, 'migrations', '0002_status.sql'), 'CREATE TABLE tasks (id uuid PRIMARY KEY, status text NOT NULL);\n'))), 'fail');
  assert.equal(outcome('LINT:api', await broken((d) => writeFileSync(join(d, 'web', 'src', 'Notes.tsx'), "export const save = () => fetch('/api/notes', { method: 'POST' });\n"))), 'fail', 'AMCP-9: a fetch outside api.ts');
  assert.equal(outcome('LINT:api', await broken((d) => writeFileSync(join(d, 'web', 'src', 'Notes.tsx'), 'export const live = () => new WebSocket("wss://x");\n'))), 'fail', 'AMCP-9: a socket outside api.ts');
  assert.equal(outcome('LINT:api', await broken((d) => writeFileSync(join(d, 'web', 'src', 'api.ts'), readFileSync(join(GOOD, 'web', 'src', 'api.ts'), 'utf8').replace("'/api/health'", "'/api/notes'")))), 'fail', 'AMCP-9: a call to a route the server lacks');
  assert.equal(outcome('LINT:api', await broken((d) => writeFileSync(join(d, 'web', 'src', 'api.ts'), readFileSync(join(GOOD, 'web', 'src', 'api.ts'), 'utf8').replace("'/api/health'", "'/internal/health'")))), 'fail', 'AMCP-9: a call outside /api');
  assert.equal(outcome('LINT:app-pages', await broken((d) => rmSync(join(d, 'web', 'src', 'Notes.tsx')))), 'fail', 'no Notes page');
  assert.equal(outcome('LINT:app-pages', await broken((d) => writeFileSync(join(d, 'web', 'src', 'main.tsx'), "import { App } from './App.tsx';\n"))), 'fail', '/notes not routed');
  assert.equal(outcome('LINT:app-pages', await broken((d) => writeFileSync(join(d, 'migrations', '0002_welcome.sql'), 'CREATE TABLE welcome_views (id uuid PRIMARY KEY);\n'))), 'fail', 'a migration for the welcome page');
  assert.equal(outcome('LINT:build-outputs', await broken((d) => writeFileSync(join(d, '.gitignore'), 'node_modules/\n'))), 'fail', 'dist not ignored');
});
