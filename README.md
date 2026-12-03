# agent.cloud starters

App starters for [agent.cloud](https://agent.cloud), the spec every starter follows, and the suite that proves it.

| | |
|---|---|
| [SPEC.md](SPEC.md) | The contract for every starter, with the tests that prove it |
| [typescript/](typescript/) | React + Vite UI, one Node 24 server (Hono), a worker, Postgres in plain SQL |
| [python/](python/) | The same UI; FastAPI on uvicorn, psycopg 3, uv, a worker |
| [rust/](rust/) | The same UI on Hono, a release-private Axum API, and portless Rust jobs on the API image |
| [conformance/](conformance/) | The linter and the black-box suite: builds each stack's images and runs them against a fake platform |

Start an app from one with `agc init --stack typescript` or `agc init --stack python`, in an empty folder. The Rust starter is in this repository; `agc init --stack rust` is not available yet.

Each starter is the same small app: a welcome page at `/` that says truthfully where the app runs and what's working, and a Notes example at `/notes` where people sign in with Google or an email link, keep notes, and get an email for each note. It has sign-in, a job queue, email, migrations, checks, observability, graceful shutdown, web auto-reload on a mirror, and an idle worker that lets the database sleep. Grow from there.

Adding a stack (Rust, Java…)? See [CONTRIBUTING.md](CONTRIBUTING.md).
