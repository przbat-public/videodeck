# Contributing

Thanks for considering contributing to video-search-app! This is a self-hosted
tool for searching, browsing and managing YouTube videos downloaded with
[yt-dlp](https://github.com/yt-dlp/yt-dlp).

## Getting started

Prerequisites:

- Node.js 24.22.3 or a later Node 24 release (`.nvmrc` pins major version 24, the Volta version manager pins exactly 24.22.3, and the `engines` fields enforce major version 24) + corepack/pnpm 12.4.2 (`packageManager`)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) in `PATH` (downloads; the
  **nightly** channel is recommended: YouTube breaks old releases regularly)
- Elasticsearch. Use the Docker command in the
  [installation reference](docs/INSTALL.md): it publishes 9200 on loopback and
  keeps the index in a named volume. A bare `docker run` without the port
  mapping leaves the app talking to a closed port while the container looks
  healthy
- ffmpeg in `PATH` (format merging, SponsorBlock cutting)
- Chrome only if you work on the browser extension

Install the pnpm workspace:

```bash
pnpm install          # frozen CI-style reset: pnpm run install:ci
```

Configure `server/.env` (copy from `server/.env.example`).

Run the stack:

```bash
pnpm run dev         # server on :3001 + Vite client on :3000 (proxies /api)
```

## Quality gates

Every change must pass, from the repo root:

```bash
pnpm run verify
```

`verify` chains format, lint, lint:types, lint:scripts, test:scripts,
knip, lint:deps, humanizer:gate, typecheck, test:coverage, test:integration and
the client e2e suite, in that order. Each step also has its own script
(listed in `AGENTS.md`) for the inner loop.

CI also runs a `pnpm audit` job (advisories of moderate severity and
above). One `CI ok` job collects the results of all the others: it fails
unless every other job passed, or was skipped because the change touched
documentation only. Releases follow `RELEASING.md`.

How the pull request checks fit together (`.github/workflows/ci.yml`):

```mermaid
flowchart TD
    pr["Pull request"]
    changes["changes job (Detect changes)"]
    docs["Lint and unit tests run,<br/>the other jobs are skipped"]
    code["Every job runs: lint, format, audit,<br/>typecheck, unit tests, integration,<br/>coverage, build, Docker images,<br/>end-to-end tests"]
    gate{"CI ok job"}
    pass["CI ok passes"]
    fail["CI ok fails, the pull request cannot merge"]

    pr --> changes
    changes -->|"documentation only"| docs
    changes -->|"code changed"| code
    docs --> gate
    code --> gate
    gate -->|"every job passed, or was skipped<br/>for a documentation-only change"| pass
    gate -->|"a job failed, or was skipped<br/>although code changed"| fail
```

Commit hooks (husky + lint-staged) run `biome check --write` on the staged
files automatically.

## Conventions

- **Commits**: [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat:`, `fix:`, `chore(tooling):`…), enforced by commitlint.
  **All commit messages, PR titles/descriptions and code comments are written
  in English.** Polish is reserved for user-facing UI strings only (via the
  i18n catalogs).
- **Formatting & linting**: Biome (`biome.json`) is the single formatter and
  primary linter. Its rules are strict (`noExplicitAny`, `noNonNullAssertion`,
  cognitive complexity ≤ 15, `noConsole`, …). Fix violations in code, never
  disable a rule; a false positive gets a per-line `biome-ignore` with a
  rationale. ESLint covers only what Biome cannot (TypeScript and React
  rules, Playwright, and the CSS Baseline check on the client stylesheets).
- **UI text** lives in i18n catalogs (`client/src/i18n/locales/`), Polish by
  default, with an English catalog; `client/src/i18n/locales.test.ts` enforces
  key parity between languages.
- **API contract** lives in `shared/schemas.ts` (zod): types are derived from
  schemas, so runtime validation and static types cannot drift.
- **Server-side data from the network**: parse, don't trust. Narrow request
  inputs (see `server/src/routes/http.ts`, `validation.ts`).
- **Tests**: every behavior change ships with tests. The server integration
  suites (real Elasticsearch/yt-dlp) are env-gated
  (`RUN_ES_INTEGRATION`, `RUN_YTDLP_INTEGRATION`) and skipped by default.

## Dependency version holds

Dependabot deliberately holds back three packages
(`.github/dependabot.yml`). Upgrade each one by hand, when the time comes:

- **`typescript` (semver-major)**: a TS major breaks the ESLint toolchain
  first (`typescript-eslint` peer range). Upgrade TS +
  `typescript-eslint` + eslint toolchain in one PR.
- **`@types/node` (semver-major)**: the runtime is pinned to **Node 24**
  (`.nvmrc`, the `engines` fields, the CI setup action and the Docker
  images); type majors must follow a Node upgrade, not lead it. Bump
  `@types/node` in the same change that moves the runtime. Node 24 is an LTS
  line: plan the next hop before its maintenance window closes.
- **`jsdom` (every minor and patch release)**: 30.1.0 broke 27 client tests
  (Radix menus), so `client/package.json` pins the version that passes.
  Move the pin by hand, after the client unit and integration suites pass
  on the new release.

Everything else, including `zod` and `react-window`, is open to a Dependabot
major PR; their 4.x and 2.x API migrations are already done.

## Pull requests

1. Open an issue first (or comment on an existing one) for anything larger
   than a trivial fix. Discuss before building.
2. Branch off `main`, keep commits focused.
3. Run the full gate list above locally.
4. PRs are linted, typechecked and tested in CI. A PR that changes code runs
   every job, both Playwright suites included; a documentation-only PR runs
   lint and the unit tests, and the other jobs report as skipped.
   Reviewers are humans. Small, well-described PRs land fastest.

## Project layout

```
server/            Express 5 + ES + download queue (yt-dlp) + AI summaries (OpenAI or DeepSeek)
client/            React 19 + Vite UI (i18n pl/en, Playwright e2e)
chrome-extension/  MV3 extension: enqueue videos from YouTube (SSE progress)
shared/            zod API contract + helpers shared by the server, the client and the extension
test-infra/        shared test infrastructure: fake Elasticsearch, mock OpenAI, the in-process server env
```

See [docs/API.md](docs/API.md) for the API reference and
[docs/architecture/](docs/architecture/) for the architecture map.
