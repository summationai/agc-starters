// The static rules (LINT:*): what can be read from the files without running anything.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { lintChecks, readChecks } from '../vendor/agc/checks.ts';
import { secretIn } from '../vendor/agc/secret-in.ts';
import { listMigrations } from '../vendor/agc/migrations.ts';
import { fail, pass, verdict, type TestResult } from '../lib/report.ts';
import type { Stack } from '../lib/stack.ts';

const table = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const read = (s: Stack, f: string) => readFileSync(join(s.dir, f), 'utf8');
const SOURCE = /\.(?:[cm]?[jt]sx?|py|rs)$/;
// The app's own code: what runs, not its tests, build output, migrations or the conformance descriptor.
const sources = (s: Stack) => s.files.filter((f) => SOURCE.test(f) && !/(^|\/)(node_modules|dist|build|target|\.cargo-home|\.venv|tests?|__tests__|migrations)\//.test(f) && !/\.(test|spec)\.[^.]+$/.test(f)
  && statSync(join(s.dir, f)).size < 512 * 1024);
const grep = (s: Stack, re: RegExp) => sources(s).filter((f) => re.test(read(s, f)));

// Every CREATE TABLE in the migrations, with its body: enough to check column types and constraints.
function tables(s: Stack): Map<string, string> {
  const sql = listMigrations(join(s.dir, s.app.db.migrations)).map((m) => m.sql).join('\n');
  const out = new Map<string, string>();
  for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?(\w+)"?\s*\(([\s\S]*?)\)\s*;/gi)) out.set(m[1]!.toLowerCase(), m[2]!);
  return out;
}
const column = (body: string, name: string) => new RegExp(`(^|[,(\\s])"?${name}"?\\s+([a-z_ ]+?)(\\s|,|$)`, 'im').exec(body)?.[2]?.trim().toLowerCase() ?? null;
const migrationSql = (s: Stack) => listMigrations(join(s.dir, s.app.db.migrations)).map((m) => m.sql).join('\n');

// APP-7, APP-12: both pages are routes of the one bundle: main.tsx sends /notes to Notes and everything else to App.
export function pageRoutes(s: Stack): string[] {
  const problems: string[] = [];
  for (const f of ['web/src/main.tsx', 'web/src/App.tsx', 'web/src/Notes.tsx']) if (!s.files.includes(f)) problems.push(`no ${f}`);
  const routes = s.files.includes('web/src/pages.tsx') ? 'web/src/pages.tsx' : 'web/src/main.tsx';
  if (s.files.includes(routes)) {
    const main = readFileSync(join(s.dir, routes), 'utf8');
    if (!/['"`]\/notes['"`]/.test(main)) problems.push(`${routes} never routes /notes`);
    if (!/\bNotes\b[^;]*from\s+['"]\.\/Notes(\.tsx)?['"]/.test(main)) problems.push(`${routes} doesn’t import Notes from ./Notes.tsx`);
    if (!/\bApp\b[^;]*from\s+['"]\.\/App(\.tsx)?['"]/.test(main)) problems.push(`${routes} doesn’t import App from ./App.tsx`);
  }
  return problems;
}

// AMCP-9: what the UI may call. Only web/src/api.ts talks to the server, and it calls only /api routes the server has,
// sign-in's /auth/*, and the agents pages' session-only /mcp/agents/* (the stated exception).
const ROUTE = (p: string) => p.replace(/\$\{[^}]*\}/g, ':p').replace(/\{[^}]*\}/g, ':p').replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':p').replace(/\?.*$/, '');
function serverRoutes(s: Stack): Set<string> {
  const out = new Set<string>();
  for (const f of sources(s).filter((f) => !f.startsWith('web/'))) {
    const text = read(s, f);
    for (const m of text.matchAll(/api\(\s*app\s*,\s*'(get|post|put|patch|delete)'\s*,\s*'([^']+)'/g)) out.add(`${m[1]!.toUpperCase()} ${ROUTE(m[2]!)}`);
    for (const m of text.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) out.add(`${m[1]!.toUpperCase()} ${ROUTE(m[2]!)}`);
  }
  return out;
}
export function uiCalls(s: Stack): string[] {
  const problems: string[] = [];
  const ui = s.files.filter((f) => /^web\/src\/.*\.(ts|tsx|js|jsx)$/.test(f) && !/\.(test|spec)\./.test(f));
  for (const f of ui.filter((f) => f !== 'web/src/api.ts')) {
    const text = read(s, f);
    for (const [what, re] of [['fetch', /\bfetch\s*\(/], ['a WebSocket', /\bnew\s+WebSocket\s*\(/], ['an EventSource', /\bnew\s+EventSource\s*\(/], ['a beacon', /\bsendBeacon\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/], ['a form action', /<form[^>]*\baction\s*=/]] as const) if (re.test(text)) problems.push(`${f} uses ${what}`);
  }
  if (!s.files.includes('web/src/api.ts')) return [...problems, 'no web/src/api.ts'];
  const routes = serverRoutes(s);
  const api = read(s, 'web/src/api.ts');
  for (const m of api.matchAll(/call<[^>]*>\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*[`'"]([^`'"]+)[`'"]/g)) {
    const [method, path] = [m[1]!, ROUTE(m[2]!)];
    if (path.startsWith('/auth/') || path.startsWith('/mcp/agents')) continue;
    if (!path.startsWith('/api/')) problems.push(`api.ts calls ${method} ${path}, outside /api`);
    else if (!routes.has(`${method} ${path}`)) problems.push(`api.ts calls ${method} ${path}, which the server doesn\u2019t have`);
  }
  return problems;
}

export const lint: Record<string, (s: Stack) => TestResult> = {
  'LINT:api': (s) => {
    const problems = uiCalls(s);
    return (problems.length ? fail : pass)(problems.length ? problems.join('; ') : 'only web/src/api.ts calls the server, and only /api routes the server has, /auth/* and /mcp/agents/*');
  },
  'LINT:manifest': (s) => {
    const web = table(table(s.raw.service).web);
    const services = table(s.raw.service);
    const worker = table(services[s.rust ? 'jobs' : 'worker']);
    const api = table(services.api);
    const db = table(table(s.raw.data).db);
    const missing = [
      typeof table(s.raw.app).name === 'string' ? '' : '[app] name',
      typeof web.port === 'number' ? '' : '[service.web] port',
      typeof web.dev === 'string' ? '' : '[service.web] dev',
      typeof web.health === 'string' ? '' : '[service.web] health',
      typeof worker.command === 'string' ? '' : 'worker/jobs command',
      typeof worker.dev === 'string' ? '' : 'worker/jobs dev',
      ...(s.rust ? [
        services.worker === undefined ? '' : 'must omit [service.worker]',
        api.build === 'api' && worker.build === api.build ? '' : 'one shared private build = "api"',
        Number.isInteger(api.port) && Number(api.port) > 0 && Number(api.port) <= 65535 && api.health === '/api/health' && typeof api.dev === 'string' ? '' : 'private API port, health and dev',
        api.paths === undefined && worker.paths === undefined && worker.port === undefined && worker.health === undefined ? '' : 'no public paths or jobs port/health',
      ] : []),
      db.env === 'DATABASE_URL' ? '' : '[data.db] env = "DATABASE_URL"',
      db.migrations === 'migrations/' ? '' : '[data.db] migrations = "migrations/"',
    ].filter(Boolean);
    const command = typeof web.command === 'string';
    const man2 = s.language === 'node' ? verdict(true, command ? 'a production command is set; npm start would also do' : 'no command: the Node image runs npm start')
      : verdict(command, command ? `command = ${String(web.command)}` : 'a Python app must set [service.web] command');
    return (missing.length ? fail : pass)(missing.length ? `missing ${missing.join(', ')}` : 'every key is present', {
      'MAN-1': verdict(!missing.length, missing.length ? `missing ${missing.join(', ')}` : 'every key is present'),
      'MAN-2': man2,
      'MAN-3': verdict(web.health === '/api/health', `health = ${String(web.health)}`),
    });
  },

  'LINT:checks': (s) => {
    const names = listMigrations(join(s.dir, s.app.db.migrations)).map((m) => m.stem);
    const warnings = lintChecks(s.raw, names);
    const { smoke, invariant } = readChecks(s.raw);
    const signsIn = smoke.some((f) => /^SIGN IN\s/.test(f.steps[0]?.trim() ?? ''));
    const races = smoke.some((f) => f.steps.some((l) => /^(POST|PUT|PATCH|DELETE)\s/.test(l.trim()) && /\sx\d+\s*$/.test(l.trim())));
    const notesRace = smoke.some((f) => f.steps.some((l) => /^POST \/api\/notes\b/.test(l.trim()) && /\sx\d+\s*$/.test(l.trim())));
    const notesInvariant = invariant.some((i) => /\bnotes\b/i.test(i.sql) && /having\s+count\(\*\)\s*>\s*1/i.test(i.sql));
    const chk1 = signsIn && invariant.length > 0 && races;
    return (warnings.length || !chk1 ? fail : pass)(warnings.length ? warnings.join('; ') : 'the checks parse with no warnings', {
      'MAN-4': verdict(!warnings.length, warnings.length ? warnings.join('; ') : 'lintChecks has nothing to say'),
      'CHK-1': verdict(chk1, `a flow starting with SIGN IN: ${signsIn}; an invariant: ${invariant.length > 0}; a racing write step: ${races}`),
      'APP-5': verdict(notesRace && notesInvariant, `racing POST /api/notes: ${notesRace}; an invariant on duplicate titles: ${notesInvariant}`),
    });
  },

  'LINT:no-dockerfile': (s) => {
    const found = s.files.filter((f) => /^(Dockerfile|Containerfile)(\..*)?$/i.test(f));
    if (found.length) return fail(`${found.join(', ')} would replace agent.cloud's default web image`);
    if (!s.rust) return pass('no Dockerfile: agent.cloud builds it with its default image');
    const file = s.files.includes('api/Dockerfile') ? read(s, 'api/Dockerfile') : '';
    const ok = /^FROM rust:1\.99\.1@sha256:[0-9a-f]{64} AS /m.test(file)
      && /^RUN --network=none cargo build --release --locked --offline$/m.test(file) && /^ENV SQLX_OFFLINE=true$/m.test(file)
      && /^USER [1-9]\d*:[1-9]\d*$/m.test(file) && s.files.some((f) => f.startsWith('api/.sqlx/query-'))
      && !s.files.some((f) => /(^|\/)rust-toolchain(?:\.toml)?$/.test(f));
    return (ok ? pass : fail)('Rust needs the pinned, locked offline SQLx API Dockerfile, non-root runtime, and machine toolchain on mirrors');
  },

  'LINT:build-outputs': (s) => {
    const ignore = existsSync(join(s.dir, '.gitignore')) ? read(s, '.gitignore') : '';
    const want = ['node_modules', 'dist', ...(s.language === 'python' ? ['.venv'] : []), ...(s.rust ? ['target', '.cargo-home'] : [])];
    const unignored = want.filter((w) => !new RegExp(`^/?${w.replace('.', '\\.')}/?\\s*$`, 'm').test(ignore) && !new RegExp(`(^|/)${w.replace('.', '\\.')}/?\\s*$`, 'm').test(ignore));
    const shipped = s.files.filter((f) => /(^|\/)(node_modules|dist|build|target|\.cargo-home|\.venv)\//.test(f));
    return unignored.length || shipped.length
      ? fail([unignored.length ? `.gitignore doesn't list ${unignored.join(', ')}` : '', shipped.length ? `would ship build output: ${shipped.slice(0, 3).join(', ')}` : ''].filter(Boolean).join('; '))
      : pass(`.gitignore lists ${want.join(', ')}, and no build output would ship`);
  },

  'LINT:lockfile': (s) => {
    const need = [...(existsSync(join(s.dir, 'package.json')) ? ['package-lock.json'] : []), ...(s.language === 'python' ? ['uv.lock'] : []), ...(s.rust ? ['api/Cargo.lock'] : [])];
    const missing = need.filter((f) => !s.files.includes(f));
    return missing.length ? fail(`${missing.join(', ')} isn't committed`) : pass(`${need.join(' and ')} committed`);
  },

  'LINT:db-config': (s) => {
    const found = grep(s, /rejectUnauthorized\s*:\s*false|sslmode\s*=\s*(disable|allow|prefer|require)\b|\bssl\s*:\s*false|sslrootcert|PGPASSWORD|PGHOST|postgres(ql)?:\/\/[^\s'"`]*@/);
    return found.length ? fail(`sets its own database connection or TLS options in ${found.join(', ')}`) : pass('connects with DATABASE_URL as given');
  },

  'LINT:migrations': (s) => {
    const dir = join(s.dir, s.app.db.migrations);
    const files = s.files.filter((f) => f.startsWith(s.app.db.migrations));
    const misnamed = files.filter((f) => !/^\d+_[a-z0-9_-]+\.sql$/.test(f.slice(s.app.db.migrations.length)));
    const t = tables(s);
    const jobs = t.get('jobs') ?? '';
    const jobColumns = ['id', 'kind', 'payload', 'run_at', 'attempts', 'locked_until', 'done_at', 'last_error'].filter((c) => !column(jobs, c));
    const notes = t.get('notes') ?? '';
    const unique = /unique\s*\(\s*user_id\s*,\s*title\s*\)/i.test(notes) || /create\s+unique\s+index[^;]*\bon\s+(?:public\.)?notes\s*\(\s*user_id\s*,\s*title\s*\)/i.test(migrationSql(s));
    const app1 = column(notes, 'id') === 'uuid' && column(notes, 'user_id') === 'uuid' && /^(text|varchar)/.test(column(notes, 'title') ?? '') && !!column(notes, 'created_at') && unique && column(t.get('users') ?? '', 'id') === 'uuid';
    const kept = /\bcomment\s+on\s+table\s+(?:public\s*\.\s*)?"?users"?\s+is\s+'agc:kept(?::|')/i.test(migrationSql(s));
    return {
      outcome: existsSync(dir) && !misnamed.length ? 'pass' : 'fail',
      evidence: existsSync(dir) ? `${files.length} migration files${misnamed.length ? `; misnamed: ${misnamed.join(', ')}` : ''}` : `no ${s.app.db.migrations}`,
      perRule: {
        'DATA-2': verdict(existsSync(dir) && files.length > 0 && !misnamed.length, misnamed.length ? `misnamed: ${misnamed.join(', ')}` : `${files.length} files, each <digits>_<slug>.sql`),
        'JOB-1': verdict(!!jobs && !jobColumns.length, jobs ? (jobColumns.length ? `jobs lacks ${jobColumns.join(', ')}` : 'jobs has every column AGENTS.md lists') : 'no jobs table'),
        'APP-1': verdict(app1 && kept, `notes: id ${column(notes, 'id')}, user_id ${column(notes, 'user_id')}, title ${column(notes, 'title')}, unique (user_id, title) ${unique}; users.id ${column(t.get('users') ?? '', 'id')}; users declared kept ${kept}`),
      },
    };
  },

  // JOB-4: the runtime test sets a short override, so check the shipped fallback separately.
  'LINT:jobs-idle-default': (s) => {
    const [file, fallback] = s.rust
      ? ['api/src/bin/jobs.rs', /^\s*let ceiling = seconds\("WORKER_IDLE_MAX_SECONDS", 3600\.0\);/m]
      : s.language === 'python'
        ? ['app/worker.py', /^IDLE_MAX_S = float\(os\.environ\.get\("WORKER_IDLE_MAX_SECONDS", "3600"\)\)$/m]
        : ['server/worker.ts', /^const IDLE_MAX_S = Number\(process\.env\.WORKER_IDLE_MAX_SECONDS \?\? 3600\);/m];
    return s.files.includes(file) && fallback.test(read(s, file))
      ? pass(`${file} defaults to a 3,600 s idle ceiling`)
      : fail(`${file} must default WORKER_IDLE_MAX_SECONDS to 3,600 s`);
  },

  'LINT:no-migrator': (s) => {
    const MIGRATORS = /^(prisma|@prisma\/client|drizzle-kit|knex|typeorm|sequelize|sequelize-cli|node-pg-migrate|db-migrate|umzug|alembic|django|yoyo-migrations|flyway|sqlalchemy-migrate)$/i;
    const deps: string[] = [];
    if (existsSync(join(s.dir, 'package.json'))) {
      const p = JSON.parse(read(s, 'package.json')) as Record<string, Record<string, string> | undefined>;
      deps.push(...Object.keys({ ...p.dependencies, ...p.devDependencies }));
    }
    if (existsSync(join(s.dir, 'pyproject.toml'))) {
      const p = table(parse(read(s, 'pyproject.toml')));
      const list = [...((table(p.project).dependencies as string[] | undefined) ?? []), ...Object.values(table(p['dependency-groups'])).flat() as string[]];
      deps.push(...list.map((d) => String(d).split(/[<>=!~\[; ]/)[0]!));
    }
    // Runtime DDL against Postgres is CONF:no-ddl's to prove: a grep can't tell it from DuckDB's in-process
    // `CREATE TABLE … AS SELECT`, or from a comment.
    const migrators = deps.filter((d) => MIGRATORS.test(d));
    return migrators.length ? fail(`depends on ${migrators.join(', ')}`) : pass('no ORM migrator among the dependencies');
  },

  'LINT:uuid-keys': (s) => {
    const t = tables(s);
    const keys = { 'users.id': column(t.get('users') ?? '', 'id'), 'notes.id': column(t.get('notes') ?? '', 'id'), 'notes.user_id': column(t.get('notes') ?? '', 'user_id') };
    const bad = Object.entries(keys).filter(([, v]) => v !== 'uuid');
    return bad.length ? fail(bad.map(([k, v]) => `${k} is ${v ?? 'missing'}`).join(', ')) : pass('users and notes are keyed on uuid columns');
  },

  'LINT:fixed-values': (s) => {
    const loose: string[] = [];
    for (const [name, body] of tables(s)) {
      if (name === 'jobs') continue; // a job's kind is open-ended by design
      for (const col of ['status', 'state', 'kind', 'type', 'role']) {
        const type = column(body, col);
        if (type && /^(text|varchar)/.test(type) && !new RegExp(`check\\s*\\(\\s*"?${col}"?\\s+in\\s*\\(`, 'i').test(body)) loose.push(`${name}.${col}`);
      }
    }
    return loose.length ? fail(`free text where a fixed list fits: ${loose.join(', ')}`) : pass('fixed-value columns use CHECK lists or enums (or there are none)');
  },

  'LINT:no-passwords': (s) => {
    // The same test as agc ship's handRolledPasswords (packages/cli/src/commands/ship.ts).
    const found = grep(s, /\b(?:bcrypt(?:js)?|argon2|scrypt(?:Sync)?|pbkdf2(?:Sync)?)\b/).filter((f) => /password/i.test(read(s, f)));
    return found.length ? fail(`hashes passwords itself in ${found.join(', ')}`) : pass('no password hashing');
  },

  'LINT:secrets': (s) => {
    const found: string[] = [];
    for (const f of s.files) {
      if (/(^|\/)\.env(\.(?!example$|sample$|template$)[^/]*)?$/.test(f)) { found.push(`${f} (an env file)`); continue; }
      const full = join(s.dir, f);
      if (statSync(full).size > 2 * 1024 * 1024) continue;
      const what = secretIn(readFileSync(full));
      if (what) found.push(`${f} (${what})`);
    }
    return found.length ? fail(`secrets in the repo: ${found.join(', ')}`) : pass(`${s.files.length} files, nothing agent.cloud's secret scan would catch`);
  },

  'LINT:no-cors': (s) => {
    const found = grep(s, /Access-Control-Allow-Origin|\bcors\s*\(|CORSMiddleware|from\s+['"](?:cors|hono\/cors)['"]|require\(['"]cors['"]\)/);
    return found.length ? fail(`CORS in ${found.join(', ')}`) : pass('no CORS anywhere');
  },

  'LINT:agents-md': (s) => {
    if (!s.files.includes('AGENTS.md')) return fail('no AGENTS.md');
    const text = read(s, 'AGENTS.md');
    if (text.includes('# agent.cloud: how to work on this app')) return fail('AGENTS.md carries agc\u2019s own section; agc init appends it');
    if (!text.includes('not in database triggers')) return fail('AGENTS.md doesn\u2019t say to keep business logic out of database triggers (DOC-3)');
    if (!text.includes('agc now "')) return fail('AGENTS.md doesn\u2019t ask the agent to say each step with agc now (DOC-4)');
    if (!/^- \*\*A foreign key:\*\* index it\b.*`unindexed-fk`/m.test(text)) return fail('AGENTS.md doesn\u2019t say to index every foreign key, naming unindexed-fk (DOC-5)');
    if (!/^- \*\*A foreign key:\*\*.*A table that links two others needs one for each: its `PRIMARY KEY \([^)]+\)` covers/m.test(text)) return fail('AGENTS.md\u2019s foreign-key line doesn\u2019t say a link table\u2019s composite primary key covers its first key only (DOC-5)');
    if (!text.includes('`unindexed-fk`, "No index on <table>(<columns>)"')) return fail('AGENTS.md\u2019s unindexed-fk line doesn\u2019t name the finding\u2019s title, "No index on <table>(<columns>)" (DOC-5)');
    if (!/^- \*\*A foreign key:\*\*.*valid index with no `WHERE`, led by all the foreign-key columns in order as key columns, not `INCLUDE` columns\b/m.test(text)) return fail('AGENTS.md doesn\u2019t explain which indexes cover foreign keys (DOC-5)');
    if (!/^- \*\*A foreign key:\*\*.*`CREATE INDEX ON public\.note_tags \(tag_id\);`.*Include the referencing table's schema, even `public`/m.test(text)) return fail('AGENTS.md must show the schema-qualified foreign-key index fix (DOC-5)');
    if (!text.includes('`no-primary-key`')) return fail('AGENTS.md doesn\u2019t say to give every table a primary key, naming the review\u2019s `no-primary-key` (DOC-6)');
    if (!text.includes('`no-primary-key`, "Table <name> has no primary key"')) return fail('AGENTS.md\u2019s no-primary-key line doesn\u2019t name the finding\u2019s title, "Table <name> has no primary key" (DOC-6)');
    if (!/^- \*\*A primary key on every table:\*\*.*A partitioned table \([^)]+\) needs one that includes the column it's partitioned by, `PRIMARY KEY \(id, created_at\)`/m.test(text)) return fail('AGENTS.md\u2019s primary-key line doesn\u2019t say a partitioned table\u2019s key includes its partition column (DOC-6)');
    // DOC-7: the line, with every path family agent.cloud's review counts as admin-looking (admin-route-answers).
    const admin = text.split('\n').find((l) => l.includes('Admin routes answer only an admin'));
    if (!admin) return fail('AGENTS.md doesn\u2019t say admin routes answer only an admin (DOC-7)');
    const unnamed = ['/admin', '/internal', '/debug', '/_debug', '/manage', '/dashboard', '/api/', 'SIGN IN', '401|403'].filter((w) => !admin.includes(`\`${w}\``));
    if (unnamed.length) return fail(`AGENTS.md\u2019s admin-route line doesn\u2019t name ${unnamed.join(', ')} (DOC-7)`);
    // DOC-7: what the review counts and what proof closes it (agent-cloud's admin-route-answers cycle 2).
    const proof = ['an admin\'s own', 'The UI\'s page counts too', 'answer 404', 'a flow of its own', 'first step', 'no `headers`', 'only `401|403`', '`HEAD` and `OPTIONS` their own proofs', 'a whole segment of digits', '`/admin/v1` doesn\'t cover `/admin/v2`'].filter((w) => !admin.includes(w));
    if (proof.length) return fail(`AGENTS.md\u2019s admin-route line doesn\u2019t say ${proof.map((w) => `"${w}"`).join(', ')} (DOC-7)`);
    if (!admin.includes('a 2xx counts even with no body') || !admin.includes('Keep those methods behind the same admin check')) return fail('AGENTS.md doesn\u2019t say automatic HEAD and OPTIONS count and need the same admin check (DOC-7)');
    if (!admin.includes('Check automatic `HEAD` and `OPTIONS` on nested admin routes too') || !admin.includes('Name a concrete `GET`, `HEAD` or `OPTIONS` path in a smoke flow')) return fail('AGENTS.md doesn\u2019t say how to check automatic responses on nested admin routes (DOC-7)');
    if (!text.includes('`agc down <name> --delete`') || !text.includes('`idle-copy`')) return fail('AGENTS.md doesn\u2019t say to delete a shipped mirror\u2019s copy with agc down <name> --delete (DOC-8, idle-copy)');
    if (!text.includes('"Copy <name> has been idle for over a week"')) return fail('AGENTS.md\u2019s idle-copy line doesn\u2019t name the finding\u2019s title, "Copy <name> has been idle for over a week" (DOC-8)');
    // DOC-8: the review files a copy by its last use, and each git branch gets its own copy (agent-cloud's idle-copy cycle 2).
    if (!text.includes('files a copy unused for over a week')) return fail('AGENTS.md\u2019s idle-copy line doesn\u2019t say the review files a copy unused for over a week (DOC-8)');
    if (!text.includes('names a mirror after the git branch')) return fail('AGENTS.md\u2019s idle-copy line doesn\u2019t say `agc up` names a mirror after the git branch, so each branch gets its own copy (DOC-8)');
    // DOC-8: a release going live is often the last thing a builder runs on an app, and agc names its copy then (cycle 4).
    if (!text.includes('When a release goes live, `agc ship` and `agc wait` end their `next` with `agc down <name> --delete`')) return fail('AGENTS.md\u2019s idle-copy line doesn\u2019t say agc ship and agc wait name the folder\u2019s copy when a release goes live (DOC-8)');
    const idleCopy = text.split('\n').find((line) => line.includes('`idle-copy`') && line.includes('"Copy <name> has been idle for over a week"')) ?? '';
    if (!idleCopy.includes('Before leaving or handing off the app, even if nothing shipped, run `agc status` to list the copies your credential can see.') ||
        !idleCopy.includes("Delete only copies you're responsible for and have confirmed nobody needs.")) {
      return fail('AGENTS.md\u2019s idle-copy line doesn\u2019t explain how to safely retire copies at handoff even if nothing shipped (DOC-8)');
    }
    if (!idleCopy.includes('after a failed migration, read any idle-copy warnings from `agc check` or `agc ship` and follow these same cleanup steps even if no warning appears.')) return fail('AGENTS.md’s idle-copy line doesn’t explain what to do after a failed migration (DOC-8)');
    if (!idleCopy.includes("Do the same if `agc check` says the mirror needs a restart or `agc ship` says the app didn't start in rehearsal.")) return fail('AGENTS.md’s idle-copy line doesn’t say to follow the same cleanup steps after a mirror restart refusal or a rehearsal startup failure (DOC-8)');
    if (!text.includes('`no-status-route`')) return fail('AGENTS.md doesn\u2019t tell a lake app to serve /api/status (DOC-9)');
    if (!/`restarts`\s*\("The app restarts unexpectedly"\)/.test(text)) return fail('AGENTS.md must name the review’s `restarts` finding with its title (DOC-10)');
    // DOC-11: the rule's name, and each of its three causes: a query per row, a missing index, an outside call in the request.
    const slow = text.split('\n').find((l) => l.includes('(`slow-route`, "<METHOD> <path> is slow")')) ?? '';
    const missing = [['one per row', /one per row/], ['an index', /\bindex\b/], ['a job for outside calls', /outside call[^.]*\bjob\b/]].filter(([, re]) => !(re as RegExp).test(slow)).map(([what]) => what);
    if (!slow || missing.length) return fail(`AGENTS.md doesn\u2019t say how to keep a route under a second${slow ? ` (it names no ${missing.join(', ')})` : ', naming the review\u2019s `slow-route` and its title, "<METHOD> <path> is slow"'} (DOC-11)`);
    if (!slow.includes('Give routes tested only in parallel a serial smoke step with realistic data')) return fail('AGENTS.md must give routes tested only in parallel a realistic serial smoke baseline (DOC-11)');
    if (!slow.includes('measure time spent waiting for database connections or locks, and shorten transactions that hold locks')) return fail('AGENTS.md must say how to diagnose contention when the serial step is fast (DOC-11)');
    if (!slow.includes('Test the same route in multiple parallel smoke steps with realistic inputs, and investigate repeated slow responses even when each batch has fast ones.')) return fail('AGENTS.md must explain how to check for repeated slow responses across parallel smoke steps (DOC-11)');
    if (!slow.includes('For routes with numeric IDs, include different test IDs in those batches, such as `/api/orders/12` and `/api/orders/34`: the early warning groups their paths by digit runs, as the review does.')) return fail('AGENTS.md must explain how to exercise numeric ID routes in different batches (DOC-11)');
    if (!slow.includes('Use a captured numeric ID such as `/api/orders/{order.id}` in one batch and another ID in the next to test the route with realistic data.')) return fail('AGENTS.md must explain how to smoke-test captured numeric IDs (DOC-11)');
    if (!slow.includes('Reuse the same captured slug, such as `/api/reports/{report.slug}`, in multiple parallel steps of one smoke flow.') || !slow.includes('measure that route with realistic data and fix the bottleneck before shipping')) return fail('AGENTS.md must explain how to exercise and fix slow captured slug routes (DOC-11)');
    if (!slow.includes('Exercise a written fixture path and a captured slug for the same route in one smoke flow, and investigate slow responses across both batches.')) return fail('AGENTS.md must explain how to exercise slow routes addressed by both written and captured paths (DOC-11)');
    if (!slow.includes('Across smoke flows, test the same fixture slug as a written path and as a captured value, and investigate repeated slow responses.')) return fail('AGENTS.md must explain how to exercise written and captured paths across separate smoke flows (DOC-11)');
    if (!slow.includes('Exercise sign-in in a `SIGN IN` smoke step') || !slow.includes('with a warm database, time the code exchange and database work separately')) return fail('AGENTS.md must say how to exercise and diagnose slow sign-in routes (DOC-11)');
    const lookup = text.split('\n').find((l) => l.startsWith('- **Lookup indexes:**')) ?? '';
    if (!lookup.includes('`unindexed-id`, "No index on <table>.<column>"')) return fail('AGENTS.md must name the unindexed-id warning and its title separately from foreign keys (DOC-11)');
    const lookupFix = ['named `id` or ending in `_id`', "isn't part of a foreign key", 'first key column of a valid index', "`PRIMARY KEY (tenant_id, sandbox_id)` doesn't lead with `sandbox_id`", '`CREATE INDEX ON sales.orders (sandbox_id);` in a migration', "Use the table's schema in the index statement", 'valid partial, primary-key or unique index', 'an expression, a later key column or an `INCLUDE` column', 'Add the index in the same migration that adds the ID column.', "Fix any warning from `agc migrate`, `agc check` or the ship's rehearsal before shipping."];
    for (const clause of lookupFix) if (!lookup.includes(clause)) return fail(`AGENTS.md lookup-index guidance must say: ${clause} (DOC-11)`);
    if (!lookup.includes('create the index on the partitioned root so existing and future partitions get it')) return fail('AGENTS.md must put lookup indexes on the partitioned root (DOC-11)');
    if (['small mirror', '`EXPLAIN`', '`Index Scan`', '`Seq Scan`'].some((phrase) => !lookup.includes(phrase))) return fail('AGENTS.md must explain how to check index use with EXPLAIN on a small mirror (DOC-11)');
    if (!text.includes('decide how long its rows are needed') || !text.includes('`unbounded-table`')) return fail('AGENTS.md doesn\u2019t say to decide how long a table\u2019s rows are needed and delete older ones (DOC-12)');
    const growing = text.split('\n').find((line) => line.includes('`unbounded-table`, "Table <name> grows and nothing deletes from it"'));
    if (!growing) return fail('AGENTS.md\u2019s unbounded-table line doesn\u2019t name the finding\u2019s title, "Table <name> grows and nothing deletes from it" (DOC-12)');
    if (!growing.includes('Name the exact table in shipped code, including its schema outside `public`') || !growing.includes("Cleanup only in tests, fixtures or seeds doesn't count")) return fail('AGENTS.md\u2019s unbounded-table line doesn\u2019t explain what cleanup the review counts (DOC-12)');
    if (!text.includes('`ON DELETE CASCADE` doesn\'t count')) return fail('AGENTS.md doesn\u2019t say a foreign key\u2019s ON DELETE CASCADE doesn\u2019t count as deleting from a table (DOC-12)');
    if (!growing.includes('A one-off `DELETE` or `TRUNCATE` in a migration does not replace recurring cleanup.')) return fail('AGENTS.md must distinguish one-off migration cleanup from recurring cleanup (DOC-12)');
    if (!growing.includes("A migration's anonymous `DO` block also runs only once; put recurring cleanup in a scheduled job instead.")) return fail('AGENTS.md must say that a migration DO block runs only once (DOC-12)');
    if (!growing.includes('For pg_cron, put the cleanup in the literal `command` SQL, not the job name or database.')) return fail('AGENTS.md must say where pg_cron cleanup SQL belongs (DOC-12)');
    if (!growing.includes("For partitioned tables, schedule the drop or detach of expired partitions in shipped code; a one-off migration that drops or detaches a partition doesn't count.")) return fail('AGENTS.md must say to schedule partition cleanup in shipped code (DOC-12)');
    if (!growing.includes('Put recurring retention on the partitioned parent rather than adding a separate delete for every child partition.')) return fail('AGENTS.md must put recurring retention on the partitioned parent (DOC-12)');
    if (!growing.includes('If you detach a partition and keep it as a standalone table, give it its own retention or declare it kept.')) return fail('AGENTS.md must say how to retain a detached partition (DOC-12)');
    const lakeQuery = text.split('\n').find((l) => /^- \*\*A lake query\b/.test(l)) ?? '';
    if (!['`lake-unbounded-query`', '"Lake queries read more than they need"', '`SELECT *`', '`LIMIT`', 'the same date partition column on both sides in every `OR` branch', '`WHERE dt >= ? AND dt < ?`', 'a comparison to another column'].every((part) => lakeQuery.includes(part))) return fail('AGENTS.md must name lake-unbounded-query and its title, and show how to bound a lake query on both sides (DOC-13)');
    if (!text.includes('`lake-no-deadline`')) return fail('AGENTS.md doesn\u2019t say to give every lake call a timeout (DOC-14, lake-no-deadline)');
    if (!text.includes('`unguarded-schedule`') || !text.includes('`AGC_RUN`')) return fail('AGENTS.md doesn\u2019t say a lake app\u2019s scheduled jobs skip rehearsals by `AGC_RUN` (DOC-15, `unguarded-schedule`)');
    // DOC-17: agent-cloud's server-errors root fix: bad input answers 4xx, naming the rule and its title.
    if (!text.includes('`server-errors`, "Requests fail with server errors, most on <METHOD> <path>"')) return fail('AGENTS.md doesn\u2019t say bad input answers 4xx, naming the review\u2019s `server-errors` and its title, "Requests fail with server errors, most on <METHOD> <path>" (DOC-17)');
    // DOC-18: agent-cloud's silent-errors root fix: each server error is logged at error level, naming the rule and its title.
    const silent = text.split('\n').find((line) => line.includes('`silent-errors`, "Server errors happen, but nothing is logged"'));
    if (!silent) return fail('AGENTS.md doesn\u2019t say to log each server error at error level, naming the review\u2019s `silent-errors` and its title, "Server errors happen, but nothing is logged" (DOC-18)');
    if (!silent.includes("Exercise the failing path in a smoke flow and verify it writes a fresh error line; don't rely on a startup error.")) return fail('AGENTS.md must tell builders to exercise the failing path and verify a fresh error line on the silent-errors line (DOC-18)');
    // DOC-16: act for the person and report in outcomes, as agent.cloud's own AGENTS.md opens (its ORI-4).
    const talking = text.split('\n## Talking to your person\n')[1]?.split('\n## ')[0] ?? '';
    const unsaid = ['never runs agc or a terminal', 'means do it, then report', 'Ask only when agc returns a decision for a person', 'says to get their yes (a brought app\'s port plan)', 'their request leaves a choice open', 'at most three plain lines', '`data.tell_person`, post it word for word'].filter((w) => !talking.includes(w));
    if (unsaid.length) return fail(`AGENTS.md has no "Talking to your person" part saying ${unsaid.join('; ')} (DOC-16)`);
    return text.trim().length > 400 ? pass(`a ${text.split('\n').length}-line stack section`) : fail('AGENTS.md is too short to explain the stack');
  },

  'LINT:descriptor': (s) => {
    const problems: string[] = [];
    if (!existsSync(join(s.dir, 'conformance.toml'))) return fail('no conformance.toml');
    for (const [k, r] of Object.entries(s.descriptor.reload)) {
      if (k === 'web' && !s.rust && !r) continue;
      if (!r) { problems.push(`[reload.${k}] missing or incomplete`); continue; }
      if (!existsSync(join(s.dir, r.file))) { problems.push(`${r.file} doesn't exist`); continue; }
      const n = read(s, r.file).split(r.find).length - 1;
      if (n !== 1) problems.push(`"${r.find}" occurs ${n} times in ${r.file}`);
      if (k !== 'worker' && !r.url) problems.push(`[reload.${k}] needs a url`);
    }
    if (!s.descriptor.setup) problems.push('[dev] setup is missing');
    return problems.length ? fail(problems.join('; ')) : pass('every reload probe names one exact spot');
  },
  // APP-6: a small seed for mirrors that start empty: declared, present, inserts only (no DDL), into tables the
  // migrations create, every insert ON CONFLICT DO NOTHING, under 200 lines.
  'LINT:seed': (s) => {
    const declared = table(table(s.raw.data).db).seed;
    if (declared !== 'seed.sql') return fail(`[data.db] seed = ${JSON.stringify(declared ?? null)}; the starter declares seed = "seed.sql"`);
    if (!existsSync(join(s.dir, 'seed.sql'))) return fail('seed.sql is declared but missing');
    const sql = read(s, 'seed.sql');
    const lines = sql.split('\n').length;
    const ddl = sql.match(/\b(create|alter|drop|truncate)\s+(table|index|type|schema|function|extension|view|sequence)\b/i);
    const known = tables(s);
    const inserts = [...sql.matchAll(/insert\s+into\s+(?:public\.)?"?(\w+)"?/gi)].map((m) => m[1]!.toLowerCase());
    const unknown = inserts.filter((t) => !known.has(t));
    const statements = sql.split(';').filter((x) => /\S/.test(x.replace(/--[^\n]*/g, '')));
    const insertsWithoutConflict = statements.filter((x) => /insert\s+into/i.test(x) && !/on\s+conflict\s+do\s+nothing/i.test(x)).length;
    const demo = /demo@example\.test/.test(sql) && /Demo Person/.test(sql);
    const problems = [
      lines >= 200 ? `${lines} lines (under 200)` : '',
      ddl ? `DDL in a seed: ${ddl[0]}` : '',
      unknown.length ? `inserts into tables no migration creates: ${unknown.join(', ')}` : '',
      insertsWithoutConflict ? `${insertsWithoutConflict} insert(s) without ON CONFLICT DO NOTHING` : '',
      inserts.length === 0 ? 'no INSERT at all' : '',
      demo ? '' : 'no demo@example.test / Demo Person',
    ].filter(Boolean);
    return (problems.length ? fail : pass)(problems.length ? problems.join('; ') : `${inserts.length} inserts into ${[...new Set(inserts)].join(', ')}, all ON CONFLICT DO NOTHING, ${lines} lines`);
  },

  // APP-7, APP-12: the welcome page and Notes are two routes of the one UI, and neither owns a table or a migration.
  'LINT:app-pages': (s) => {
    const problems = pageRoutes(s);
    const named = listMigrations(join(s.dir, s.app.db.migrations)).filter((m) => /welcome/i.test(m.stem) || /welcome/i.test(m.sql)).map((m) => m.stem);
    if (named.length) problems.push(`migrations name the welcome page: ${named.join(', ')}`);
    return (problems.length ? fail : pass)(problems.length ? problems.join('; ') : 'main.tsx routes /notes to Notes and the rest to App; no migration names the welcome page');
  },
};
