# Contributing

## Changing a starter

Make the change, then run its own checks and the conformance suite:

```sh
cd conformance && npm ci
node run.ts ../typescript     # or ../python or ../rust: lint, build, fake platform, dev-mode reloads
```

CI runs the same thing for every stack on every PR, and a starter that doesn't pass fails it. The suite's own tests (`cd conformance && npm test`) also run `npm audit` on every stack's `package-lock.json` (including `python/`'s for the shared UI's build tools) and fail on any high or critical finding, so CI does too; fix one with `npm audit fix --package-lock-only` in that stack's folder, which keeps the versions within `package.json`'s ranges. Keep `web/` identical across stacks: CI diffs it. A change to the UI goes into every stack in the same PR.

## Changing the spec

[SPEC.md](SPEC.md) is the contract, and the rules come before the code. Change it in its own PR, or in the PR whose behaviour needs it, and get it reviewed. Every rule names the test that proves it (`LINT:*`, `CONF:*`) or is marked `review`. The suite reads the rules from SPEC.md, and its own tests fail if a rule names a test that doesn't exist, or if a test exists that no rule names, or if two rule lines define the same ID (naming the ID and each line, so parallel PRs that each took the next free ID get renumbered before they merge). A new rule therefore lands with its test, and with every stack passing it.

## Adding a stack (Java, Go…)

A stack is a directory, `<language>/`, holding the same notes app ([SPEC.md §11](SPEC.md)) and passing every rule. In order:

1. **Use a platform default image for web.** If the language runs the web itself, add its default image in agent-cloud, as `docs/specs/python-apps.md` did for Python (`packages/cli/src/stack.ts` and `packages/runner/src/build.ts`). If web can use an existing default and a private service runs the new language, start from `rust/`: keep the default Hono web, declare the service in the manifest and supply its own Dockerfile. Points to settle:
   - a small multi-arch base;
   - a frozen lockfile install;
   - the shared UI built in a Node stage into `web/dist`;
   - a non-root user;
   - unbuffered logs;
   - `HOME=/tmp`;
   - the manifest's `command` under agent.cloud's signal wrapper.
2. **If you added a default image, vendor it here:** `conformance/vendor/sync.sh <agent-cloud checkout>`, then teach `conformance/lib/stack.ts` (`languageOf`) and `conformance/images/index.ts` (`dockerfileFor`) the new language.
3. **Write the starter** in `<language>/`:
   - copy `web/` from `typescript/` unchanged, and the migration;
   - implement the routes, sign-in, the worker and logging the way the rules say;
   - write `agentcloud.toml` (the checks in §11 included), an AGENTS.md stack section and a README;
   - add `conformance.toml`, which names the files the reload tests edit.

   The TypeScript and Python starters show every rule in about 400 lines each.
4. **Pass it:** `node conformance/run.ts ../<language>` until every MUST rule passes. The `review` rules are for your PR's reviewer.
5. **Add it to CI:** append the stack to the matrix in `.github/workflows/conformance.yml`, with a step for its own checks (compiler, linter, tests).
6. **Release it:** the next tagged release carries it (`scripts/release.sh`), and agent-cloud's `agc init --stack <language>` can offer it.

## Releasing

A merge to main releases itself. Once a commit passes conformance on main, `.github/workflows/release.yml` takes main's newest commit that passed (`scripts/newest-passed.sh`), whichever run woke it, so a run GitHub drops or one that finishes out of order loses nothing. Then it asks `scripts/next-release.sh` what that commit gets:
- **A change to what a release holds** since the highest `vX.Y.Z` tag is tagged the next patch version (v1.2.3 to v1.2.4). "What a release holds" is the archive `scripts/archive.sh` builds, compared file by file with its executable bits: a stack, SPEC.md, LICENSE, or a `.gitattributes` change that adds or removes a file from it. Then `scripts/release.sh <tag> --publish` publishes it, and the published asset's sha256 is checked against the one it built.
- **Anything else** releases nothing: a change only to docs, CI, the conformance suite or a stack's `conformance.toml`, a commit already released, or one a later release already holds.
- **A commit tagged by hand** with no Release yet is published under that tag. That's how a minor or major version goes out: tag the merge commit (`git tag v1.3.0 && git push origin v1.3.0`) before its conformance run ends, or run `scripts/release.sh v1.3.0 --publish` yourself. The next automatic release counts on from it.

`scripts/release.sh` builds `dist/starters-<tag>.tgz`: every stack, SPEC.md and LICENSE, without the conformance descriptors. It prints the sha256, and creates the GitHub Release with the file attached. agent-cloud's CLI pins one version and its sha256 (STK-4 in agent-cloud's `docs/specs/init-stack.md`), and moving the pin is a reviewed PR there. The release's notes and its run's summary give the sha256 that PR needs. `sh scripts/test-release.sh` tests the release scripts, and CI runs it on every PR.
