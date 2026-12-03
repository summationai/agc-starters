# agent.cloud starter: Python

A small, complete app to grow from. It opens on a welcome page that says truthfully where it runs and what's working, and its Notes example at `/notes` shows every piece together: people sign in with Google or an email link, keep notes, and get an email for each note. It's built on FastAPI, psycopg 3 and uv, with a React UI. It covers everything an agent.cloud app needs: sign-in, a worker with a job queue, email, migrations, checks and observability. It passes the [starter spec](https://github.com/summationai/agc-starters/blob/main/SPEC.md).

## Run it

```sh
agc init --stack python --name <what-it-does>   # in an empty folder: copies this, creates the app
uv sync && npm ci                                # once, and after a dependency changes
agc up --detach                                  # your mirror: http://localhost:<port>, reloading on save
agc check && agc ship
```

You need uv and Node 24 (for the UI). `agc up` doesn't install dependencies: run `uv sync && npm ci` first.

To switch an existing app to ty: (1) replace `pyright` with `ty>=1.0,<2` in the dev dependencies and run `uv lock`, (2) replace `[tool.pyright]` with the `[tool.ty.src]` and `[tool.ty.environment]` settings from the [starter's pyproject.toml](https://github.com/summationai/agc-starters/blob/main/python/pyproject.toml), and (3) replace `uv run pyright` with `uv run ty check` in `AGENTS.md` and any CI checks.

## Layout

The server is `app/main.py` (routes), `auth.py` (sign-in), `worker.py` (jobs) and `db.py`. The UI is in `web/src/`, the same as the TypeScript starter's: the welcome page in `App.tsx` (its facts come from `app/welcome.py`, `GET /api/welcome`) and the Notes example in `Notes.tsx`. Both are yours to replace. Schema changes go in `migrations/`, and the checks in `agentcloud.toml`. AGENTS.md says how to add a route, a table or a job.

Add web pages in `web/src/pages.tsx` and mark a page anonymous only if it needs no session. `npm run build` prerenders the page views; production serves HTML and Markdown only for public pages. Discovery uses the summary in `features.toml` if present. To supply your own `robots.txt`, `sitemap.xml`, `llms.txt` or `agents.md`, put it in `web/public/`. Generated robots lets search and assistant crawlers fetch public pages, their Markdown alternates, discovery files and public static files. It disallows other paths and signals no AI training by default. To opt in to training, set `ai_train = true` under `[discovery]` in `agentcloud.toml` and ship.

Canonical links, `og:url` and the sitemap use `AGENTCLOUD_APP_URL`. Under [MREL-5](https://github.com/summationai/agent-cloud/blob/main/docs/specs/mirror-release-state.md), agent.cloud provides its own address there even if the app has active custom domains; it doesn't tell the app which one is primary. To publish your own domain in those URLs, configure it explicitly in your app rather than choosing it from the incoming `Host` header.

If a prerendered page displays its own origin, don't read `window.location.origin` during its first render. The build has no browser origin, and opening the page on `127.0.0.1` can surface React hydration error #418. Render the same initial value at build time and in the browser, then read the browser's origin in `useEffect`.
