# The Rust starter

A Hono web app with a React + Vite UI, sign-in and MCP. The web serves readable pages without JavaScript and forwards authenticated notes routes to a private Axum API. The API writes a note and queues its email in one PostgreSQL transaction. Rust jobs send the email through agent.cloud.

## Run on your mirror

In a linked app containing this starter, run `agc up --detach`. Use Node 24 and Cargo/Rust from your machine. The mirror fetches locked crates before it closes egress, compiles the Rust binaries offline, then starts the private services and the web app. Only the web address is for your browser.

Hono and Vite reload on save. The Rust dev commands can rebuild on save when their environment has the machine toolchain and a writable Cargo cache. If the mirror only exposes the prebuilt binaries, use `agc down` (keeps the database) and `agc up --detach` to rebuild after a Rust edit.

## Layout

- `server/`: public Hono routes, session and sign-in, discovery, MCP and the notes proxy.
- `api/src/bin/api.rs`: Axum notes routes and the SQLx pool. `api/src/bin/jobs.rs`: the portless polling process. Both use `api/src/jobs.rs` for delivery.
- `web/`: shared React UI and prerendered pages. `migrations/`: plain SQL applied by agc. `agentcloud.toml`: services, smoke flows and invariants.
- `api/src/storage.rs` and [STORAGE.md](STORAGE.md): optional signed browser uploads and downloads.

## Extend and test

Hono only signs people in, serves pages and MCP, and forwards requests; every query of the app's own tables and all business logic live in Axum. Implement the route in Axum, including business validation and authorization, then register its public entry point with `api()` in `server/app.ts` so it is also an MCP tool. In Hono, check the JSON request shape for transport and MCP, resolve the signed-in identity, and forward with `forwardApi`. Never forward caller credentials or asserted identity. The API trusts the web's assertion because its port stays inside the release; do not give it ingress `paths` or publish it separately.

Add jobs alongside their Rust handlers. Enqueue in the same transaction as the change, schedule that job after commit, and keep it retryable with a stable delivery key. Extend the manifest’s checks for behavior a release must keep.

```sh
npm ci
SQLX_OFFLINE=true cargo build --locked --manifest-path api/Cargo.toml
SQLX_OFFLINE=true cargo test --locked --manifest-path api/Cargo.toml
npm run typecheck && npm test
```

The web's database-backed tests use `createdb` on a disposable local Postgres that your user can access. For a changed SQLx query, apply migrations to a disposable database and regenerate `.sqlx/` metadata from `api/`: set `DATABASE_URL` to that database and run `SQLX_OFFLINE=false SQLX_OFFLINE_DIR="$PWD/.sqlx" cargo check --locked`. Normal builds use the committed metadata even when a mirror sets `DATABASE_URL`. Commit the changed metadata with the query (remove metadata for queries you removed).

The private `api/Dockerfile` builds both binaries. It uses a trusted `.agc-cargo/registry/` build input when supplied or fetches from crates.io in a normal release before compiling offline. Do not commit the registry or build outputs.
