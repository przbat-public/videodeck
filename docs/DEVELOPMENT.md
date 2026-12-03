# Development reference

Contributor reference: linting and formatting rules, the test matrix, the
strict TypeScript flags, frontend architecture decisions, the full project
layout and a glossary of the repo's own terms. The day-to-day commands live
in the README; AGENTS.md and CONTRIBUTING.md hold the working agreements.

## Linting and Formatting

The project uses Biome (formatter + linter) and ESLint (TypeScript, React,
Playwright and CSS rules) to keep the code consistent.

Biome's `biome.json` in the root directory is the single source of truth for
formatting (single quotes, line width 120) and for the strict lint rules
(`noExplicitAny`, `noNonNullAssertion`, cognitive complexity ≤ 15,
`noConsole`, …). ESLint's flat config (`eslint.config.mjs`) covers `server/src/`,
`shared/`, `client/src/` (TypeScript and the stylesheets), `client/e2e/` and
`chrome-extension/src/` (the generated `*.js` files of the extension are
ignored) and carries only the rules Biome cannot handle: the typescript-eslint
recommended set (no type information), React rules (`@eslint-react`,
react-hooks, react-refresh), Playwright rules and the CSS rules of
`@eslint/css`, which hold the stylesheets to Baseline 2025. Flat config only
lints files below its own directory, and `shared/` sits outside both
workspaces, which is why lint and formatting are run from the root. The
configuration tells the React plugin that the project targets React 19
(`settings['react-x']`). Components accept `ref` as a regular prop (without
`forwardRef`).

### Checking the code (lint)

```bash
pnpm run lint          # biome check + repository-invariant scripts
pnpm run lint:types    # eslint --max-warnings 0 (TypeScript, React, Playwright, CSS)
```

ESLint runs with zero tolerance (`--max-warnings 0`): every ESLint warning
fails the run, so the list of issues cannot grow. Biome fails the run only
on errors. A rule at warning level, such as `noBarrelFile` and
`noReExportAll`, the two rules `biome.json` sets to `warn`, prints its
findings and the run still passes. The only ESLint exceptions in the app
code are per-line `eslint-disable-next-line react-hooks/set-state-in-effect`
comments on the client's fetch-on-mount effects, each naming its reason
(the rule note in `eslint.config.mjs` explains why the rule over-reports).

### Auto-fixing errors

```bash
pnpm run lint:fix
```

### Code formatting

```bash
pnpm run format
```

### Checking formatting (without changing files)

```bash
pnpm run format:check
```
## Tests

The project uses **Vitest** for the backend, the frontend and the Chrome extension.

### Running tests

**All projects:**

```bash
pnpm test
```

**Backend only:**

```bash
cd server && pnpm test
cd server && pnpm run test:watch  # Watch mode
cd server && pnpm run test:coverage  # With coverage report
```

**Frontend only:**

```bash
cd client && pnpm test  # One-off run (test:run is an alias kept for CI)
cd client && pnpm run test:watch  # Watch mode
cd client && pnpm run test:ui  # Graphical interface
cd client && pnpm run test:coverage  # With coverage report
```

**Chrome extension only:**

```bash
cd chrome-extension && pnpm test  # One-off run
cd chrome-extension && pnpm run test:watch  # Watch mode
```

**Integration tests with a real Elasticsearch** (reindex flow with
alias switching, diacritic folding, searching transcripts; they are
skipped in the regular `pnpm test`):

```bash
cd server && pnpm run test:integration  # requires a running Elasticsearch; tests never read server/.env, so export ELASTICSEARCH_URL for a cluster that is not on localhost:9200
```

**Integration tests with a real yt-dlp**: download-queue argument templates
checked against the installed binary (`--simulate`, without
downloading; skipped in the regular `pnpm test`). CI runs the same suite
against the version and the extras `server/Dockerfile` pins. The test for
`impersonate: true` needs curl_cffi, which Homebrew's yt-dlp lacks, so it
fails with that yt-dlp. It passes once
`pipx install "yt-dlp[default,curl-cffi]"` puts a yt-dlp that has curl_cffi
first on PATH:

```bash
cd server && pnpm run test:ytdlp-integration  # requires yt-dlp on PATH
```

**Property-based tests (fast-check)**: parser invariants (VTT, SSE,
yt-dlp progress, YouTube id, runPool) for arbitrary inputs, with automatic
minimization of counterexamples; on the server and extension side.

**End-to-end tests (Playwright)**: the real app (Vite) with the API mocked
at the browser level; no backend and no Elasticsearch. Scenarios:
URL-driven search, "Show more" (pl: „Pokaż więcej") pagination, the details page
with the player and subtitles, the channel console (`/download`), the
language and theme switches, the Elasticsearch outage banner, the library
arrival notice, and the responsive layout at phone, tablet and desktop widths:

```bash
pnpm run test:e2e  # first run and after every Playwright upgrade: cd client && pnpm exec playwright install chromium
pnpm run test:e2e:preview  # the same suite against the production build, served by vite preview
```

The suite reuses a server already listening on port 3000, which is convenient
while this app's dev server runs and wrong when another project's does: the
tests then exercise that application. Pass a port to start a fresh one beside
it: `E2E_PORT=3210 pnpm run test:e2e` (the override also disables reuse). The
variable reaches the whole gate, so `E2E_PORT=3210 pnpm run verify` works with
another dev server holding 3000.

Server route tests check responses against contract schemas (`shared/schemas.ts`),
and the VTT parser is pinned by fixtures from real yt-dlp files.

### Test coverage

```bash
# Backend
cd server && pnpm run test:coverage

# Frontend
cd client && pnpm run test:coverage
```

Coverage reports are generated in the `coverage/` folder.

Each of the three apps has coverage thresholds
configured (`test.coverage.thresholds` in `server/vitest.config.mts`,
`client/vite.config.ts` and `chrome-extension/vitest.config.ts`), and
`pnpm run test:coverage` from the root runs all three.
The thresholds sit just below the current level. They are meant to catch
regressions, not to be a goal in themselves. When coverage grows, it is worth
raising them. The extension's coverage counts every file in
`chrome-extension/src/`: the service worker, the content script, the popup
and the options page.

## Development best practices

### Architecture

- **Separation of concerns** - layered structure: routes, services, utils
- **State management** - reducers for complex state in React
- **Custom hooks** - reusable logic (useVideoSearch, useVideoDetail, useDownloadQueue)
- **Elasticsearch** - indexing and searching videos with full-text search and sorting
- **Recursive structures** - nested comment tree
- **Toast notifications** - unobtrusive success/error messages (react-hot-toast)
- **Structured logger** - `server/src/utils/logger.ts` is the only place that touches `console`; the rest of the code logs through it (level + timestamp, `LOG_LEVEL`), and the middleware logs every request that reaches it (method, path, status, time) with a correlating `X-Request-Id` in the header and logs. The Host header check, the rate limiter and the JSON body parser run before it, so a request they turn away leaves no request line and no `http_requests_total` sample. A `/health/live` probe that answers 200 is left out on purpose: the server image's healthcheck sends one every 30 s, so it counts in the metrics and stays out of the log
- **Central error handling** - Express 5 forwards rejected handlers to a single middleware (`server/src/app.ts`), so every unhandled error is a consistent JSON 500 and a full log with the route, no try/catch in every handler
- **Contract validation** - the bodies of `POST /api/folder/queue` and `PUT /api/folder/config` are parsed with zod schemas (`server/src/routes/validation.ts`); a validation error is a 400 with the first problem described directly
- **Dependency injection** - `createApp` takes the token and the download queue (`createFolderRouter(queue)`), and the ES client has an injection point. Tests do not reach for module singletons
- **Graceful shutdown** - `SIGINT`/`SIGTERM` cancels queue jobs (kills yt-dlp), shuts down the server, and forces exit after 10 s (`server/src/shutdown.ts`)

The order a request passes through `createApp` in `server/src/app.ts`:

```mermaid
flowchart TD
    host["Host header check: loopback, ALLOWED_HOSTS<br/>or no Host header, else 403"]
    helmet["helmet security headers"]
    limit["Rate limit per client IP, else 429<br/>(media reads the access check allows do not count)"]
    cors["Cross-Origin Resource Sharing (CORS)<br/>headers for allowed browser origins.<br/>An OPTIONS request from one of them,<br/>or with no Origin, ends here with 204"]
    json["JSON body parser"]
    log["Request logger: one log line and one metrics sample"]
    access["Access check, on /api and /metrics only:<br/>Sec-Fetch-Site and Origin, then the API token,<br/>else 403 or 401"]
    routes["Routes, then a JSON 404 for unknown paths"]
    errors["Central error handler: JSON 500,<br/>or 503 when Elasticsearch is unreachable"]

    host --> helmet --> limit --> cors --> json --> log --> access --> routes
    json -->|"a body that does not parse"| errors
    routes -->|"a handler throws"| errors
```

### Code quality

- **TypeScript** - strong typing across the project (details below)
- **Unit tests** - high test coverage (Vitest)
- **Linting** - Biome's strict rules first, ESLint for what Biome cannot check (see Linting and Formatting above)
- **Formatting** - Biome for consistent formatting
- **Validation** - checking API parameters and file paths

### Security

- **Path traversal protection** - file name sanitization
- **Path validation** - checking file existence before serving
- **Environment separation** - separate configuration for dev and prod
- **Environment variables** - sensitive data in `.env` (not committed)
- **The dev server on the local network (LAN)** - `pnpm run dev` serves
  the client on loopback, where browsers add a `Sec-Fetch-Site` header to
  each request. Opened from another machine through `vite --host`, the page
  sends its writes with its LAN address as `Origin` and without that
  header. The dev proxy also rewrites `Host` to `localhost:3001`, so the
  server answers 403 until that LAN address is in `ALLOWED_HOSTS`
  (`server/.env`). Making the proxy forward the address in
  `X-Forwarded-Host` would not help on its own, since the server counts
  that header only for a loopback or listed name. The proxy's `xfwd`
  option, which adds the `X-Forwarded-*` headers, stays off: its
  `X-Forwarded-For` makes the rate limiter report an error unless
  `TRUST_PROXY` is set

### Typing

All three projects are compiled with TypeScript 6.0 (the same version Cursor uses to highlight errors). Beyond `strict`, the following are enabled:

| Flag                                                                    | Effect in practice                                                                                                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `noUncheckedIndexedAccess`                                              | `array[0]` and `record[key]` have type `T \| undefined` - you must check before using                                                                                          |
| `exactOptionalPropertyTypes`                                            | a field `x?: string` can be omitted, but must not be assigned `undefined`; objects with optional fields are built by `stripUndefined()` from `server/src/utils/objectUtils.ts` |
| `noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch` | Express handlers end with `res.json(...); return;`, not `return res.json(...)`                                                                                                 |
| `noUnusedLocals`, `noUnusedParameters`                                  | unused variables are a compile error (deliberately ignored parameters start with `_`)                                                                                          |
| `verbatimModuleSyntax` (client, extension)                              | types are imported via `import type`; on the server, ESLint enforces the same (`consistent-type-imports`)                                                                      |

**The shared API contract** lives in the `@videodeck/shared` workspace package: the zod schemas (`schemas.ts`) are the single source of truth for response shapes, and `api.ts` re-exports the types derived with `z.infer` (plus request types and the event types of the Server-Sent Events (SSE) streams). The server, client, and extension import the types as `@videodeck/shared/api`; the client **parses** every response against a schema (parse, don't trust), and the server route tests check responses against the same schemas, so types and validation cannot drift apart. `api.ts` stays types-only (`import type` enforced by ESLint). The runtime modules are deliberate: `schemas.ts` is shared by all three apps, `sse.ts` by the client and the extension, `youtube.ts` by the server and the extension, `dates.ts` and `search.ts` by the server and the client, and `progress.ts` is the server's alone.

Express routers use `RouteHandler<Params, Response>` from `server/src/routes/http.ts`: path params are derived from the route pattern, `req.body` is typed `unknown` and narrowed with the `readBody`/`readString` helpers, and `res.json()` only accepts the contract type (or `ApiError`). `any` is banned by lint (`no-explicit-any: error`) in code and tests.
## Frontend architecture

A short overview of the client's architectural decisions and what was consciously **not** implemented:

- **StrictMode**: enabled; dev double-renders to catch impure renders.
- **Reducers on `as const`**: action types are `as const` + a union type
  instead of enums (less runtime code, full literal inference in `switch`).
- **`useDebouncedValue`**: a single debounce hook (search phrase and channel filter).
- **Virtualization**: the channel's video list on the channel console uses
  react-window 2 (`List` with `useDynamicRowHeight`, thousands of rows of
  measured height); the search result grid is a
  responsive grid of variable-height cards, so instead of react-window
  it uses `content-visibility: auto` (the browser skips rendering cards
  off-screen).
- **TanStack Query**: a recommendation, not an implementation. Around 400
  lines of hand-written fetch hooks (useVideoSearch, useVideoDetail, useStatus,
  useDownloadQueue) cover the caching, retries, and synchronization that
  TanStack Query provides out of the box; the migration is worth doing at the
  next larger data refactor, not during small changes.
- **React Compiler**: enabled. `client/vite.config.ts` runs
  babel-plugin-react-compiler through `@rolldown/plugin-babel` and the
  `reactCompilerPreset` of `@vitejs/plugin-react`, for the dev server, the
  production build and the integration suite. Only the unit test run skips
  the compiler, so its coverage measures the source as written. The manual
  `memo`/`useCallback` in VideoItem, VideoCard and CommentComponent stays,
  because removing it changes compiler output.

## Developer tooling

- **Shared TypeScript**: `tsconfig.base.json` at the root holds the common
  strictness rules (strict, exactOptionalPropertyTypes, noUncheckedIndexedAccess, …);
  client/server/extension inherit them and add only their own options. The
  server has `isolatedModules` (per-file typecheck), and the extension
  typechecks the whole `../shared` directory, not selected files.
- **Husky + commitlint + lint-staged**: `pre-commit` formats and lints
  changed files (biome check --write), `commit-msg` enforces
  the conventional commits convention (`feat:`, `fix:`, `chore(tooling):`, …),
  which ends the mixed styles in the history.

## Glossary

The terms the code comments, the docs and the changelog use, one name for
each idea.

### Library and files

- **Channel folder**: A folder of the library (`VIDEOS_FOLDER_PATH`) that holds one YouTube channel's downloads, with its `config.json`, `list.json` and `archive.txt`.
- **Collection folder**: A folder whose `config.json` sets `kind: "collection"`: single downloads from many channels, with no `channelUrl` and no `list.json`. Its video list and counts come from the folder index.
- **Stem**: The part of a video's file name that all of its files share, without the extension (`baseName` in the code and the API). New downloads use `<upload_date>_<title>_<id>`, older ones `<upload_date>_<title>`.
- **Sidecar files**: The files yt-dlp writes next to a video's media file under the same stem: `<stem>.info.json`, `<stem>.description`, the thumbnail, the WebVTT subtitle files (`<stem>.<language>.vtt`) and a live chat replay.
- **Sibling video**: Another video in the same folder whose stem is this stem plus a dot and more. Older names keep a title's dot, so "Part 1.5" sits next to "Part 1", and the subtitle and thumbnail rules never count a sibling's files as this video's.
- **Archived files**: The files already downloaded into a channel folder, the store of record. A metadata refresh may add to them and update them, but never deletes one of them or an archived comment. `server/src/services/refreshStaging.ts` also calls them the live files, and "the archive" there means these files, not `archive.txt`.
- **archive.txt**: yt-dlp's download archive in each channel folder, one `youtube <id>` line per downloaded video, so yt-dlp never downloads a video twice. Downloads, the folder index refresh after a job and a rebuild of the folder index (`POST /api/folder/rebuild-index`) only add lines; only `POST /api/folder/archive/reconcile` removes them, and it refuses a folder that looks like an unmounted drive.
- **Catalog**: A channel's `list.json`: its video list as yt-dlp's channel listing (`--flat-playlist`) returned it, with the availability of each video.
- **Folder index**: `.videos-index.json` in each channel folder, built from the disk (`server/src/services/folderIndex.ts`): one entry per downloaded video with its stem, its file sizes and the sidecar files it has. It is not the Elasticsearch index. The writes of one folder run one after another, in its write chain.
- **Digest file**: `<stem>.summary.sha256` next to a stored summary. It holds the SHA-256 hash of the subtitle text the summary was made from, and the summary counts as current while the subtitle still has that text. A summary saved before digest files existed counts as current while it is not older than its subtitle.
- **Truncation marker**: `<stem>.summary.truncated`, a file holding `1` when the summary was made from a subtitle cut to fit the AI model's input budget.
- **Human track, machine captions**: A human track is a subtitle a person wrote, which `info.json` lists under `subtitles`. Machine captions are the ones YouTube generates, and a metadata refresh never replaces a human track with them.
- **Original-language captions (`<lang>-orig`)**: The machine captions of the audio a video was recorded in, as yt-dlp lists them next to the plain `<lang>`. For a video YouTube dubs automatically the plain entry can hold a translation from a dubbed audio track instead. Every job asks yt-dlp for both, and `server/src/services/originalSubtitles.ts` keeps one file per language under the plain name `<stem>.<lang>.vtt`. A sidecar repair removes only an `-orig` file it wrote itself, so one already in the archive stays.
- **Library watch, reconcile, backstop**: The library watch (`server/src/services/libraryWatch.ts`) notices folders that appear or go away. A reconcile is the re-read of the library folders from disk that follows (`reconcileLibrary` in `server/src/services/libraryState.ts`; unrelated to `POST /api/folder/archive/reconcile`, which repairs `archive.txt`), and the backstop runs one at least once a minute (`LIBRARY_WATCH_BACKSTOP_MS`) for the events a platform drops.

### Download queue

- **Update, sidecar repair, comment repair**: Queue jobs for a video already on disk. An update ("Update" in the UI) fetches its metadata again. A sidecar repair (`method: "sidecars"`) fetches only the missing sidecar files, with `--no-overwrites`. A comment repair (`method: "comments"`, "Refresh comments") fetches the comment section again.
- **Metadata job**: An update or a repair. yt-dlp runs with `--skip-download` and writes only sidecar files, under the stem of a video already on disk. Metadata jobs share the `UPDATE_CONCURRENCY` limit, and downloads have `DOWNLOAD_CONCURRENCY` to themselves.
- **Slot**: A place under one of the queue's two limits: `DOWNLOAD_CONCURRENCY` for downloads, with at most one download per folder, and `UPDATE_CONCURRENCY`, shared by updates and repairs.
- **Staging directory**: `.videodeck-staging/<jobId>/` inside a channel folder. An update and a comment repair write there instead of over the archived files, the server merges the result in by rules that only ever add or improve and never lose an archived file or comment (`server/src/services/refreshStaging.ts`), and the directory is removed when the job ends (the empty `.videodeck-staging/` parent goes at the next boot).
- **Staged run**: A queue job whose yt-dlp output goes into the staging directory, that is an update or a comment repair. A download and a sidecar repair write in place.
- **Post-job hook**: What runs after a queue job ends well (`indexChangedVideos` in `server/src/services/downloadQueue/postJobIndexing.ts`): the folder index refresh, the check that the job's video file is on disk, and the search indexing of the videos that changed. For a staged run it starts once the merge into the channel folder is done, and the merges and hooks of one folder run one at a time.
- **Channel listing**: The yt-dlp run with `--flat-playlist` that lists a channel's videos and writes its catalog. One runs per folder at a time, and a request that arrives while it runs gets the same result.
- **Argument template**: The yt-dlp argument list the queue builds for one kind of job (`buildYtDlpArgs` in `server/src/services/ytdlp.ts`). CI checks the templates against the real yt-dlp, offline.
- **Channel console**: The Downloads page of the web UI (`/download`), with one row per channel folder: its counts, what its videos are missing and the repairs it offers. Older text calls it the folder console or the download console.

### Search index

- **Index alias, index version**: Each folder's search index is a fixed Elasticsearch alias, `videos_<sha256(folderPath)[:16]>`, that points at one physical index version, `videos_<hash>_<timestamp>`. A reindex writes a new version, moves the alias to it and deletes the old one, so search keeps working during the rebuild.
- **Full reindex**: Refresh index (`POST /api/videos/refreshCache`) without `onlyMissing`, which in the UI means "missing only (use existing index)" unchecked: every folder gets a new index. With `onlyMissing`, only the folders that have no index yet are built.
- **Analysis version**: `_meta.analysis_version` in an index mapping, the version of the rules the index was built under (field types, analyzers and what a reindex writes). At boot the server warns about each folder whose index has an older one, and a full reindex brings it up to date.
- **Write block**: A write-level block Elasticsearch puts on the cluster or on one of the library's `videos_*` indices, such as `index.blocks.read_only_allow_delete` on every index of a node whose disk passed the flood-stage watermark (95% full by default). Search keeps working, new documents are refused, and `/health` reports `writes: "refused"`.
- **`FAIL_FAST_WINDOW_MS`**: For 5 s after a request finds Elasticsearch unreachable, the server answers reads with 503 at once instead of waiting out the Elasticsearch client's retries, unless a health probe has just seen the cluster come back (`server/src/services/elasticsearch/connection.ts`).

### Requests and security

- **Loopback**: The machine's own addresses: `localhost`, `127.0.0.1` and `[::1]`.
- **Host check**: `createHostGuard` in `server/src/app.ts`, the first step every request meets. A `Host` header that is neither loopback nor listed in `ALLOWED_HOSTS` gets a 403.
- **DNS rebinding**: An attack in which a hostile website makes its own domain name resolve to your server's address, so the browser treats your API as part of that site. The browser still sends the hostile name in the `Host` header, which is why the Host check stops it.
- **Sec-Fetch-Site header**: A header browsers add to say where a request comes from: `same-origin`, `same-site`, `cross-site` or `none` (an address the user opened directly). Browsers send it only to HTTPS and loopback addresses, so a request to a plain-HTTP address in the local network (LAN) arrives without it.
- **Access check**: The code in front of `/api` and `/metrics` (`createAuthorizer` in `server/src/routes/http.ts`, mounted by `createAuthMiddleware`). It judges a browser request by its `Sec-Fetch-Site` header, or by its `Origin` header when that one is missing, and then compares the API token when `API_TOKEN` is set. The rate limiter asks the same code, so a file read it refuses still counts, and the client's `GUARD_STATUSES` lists its refusals (401 and 403) next to the 429 of the rate limit.
- **Trusted origin**: An origin the access check lets in on its own: the dev client on `localhost` or `127.0.0.1` (ports 3000, 4173 and 5173), an entry in `CORS_ORIGINS`, and a Chrome extension (only the ids in `EXTENSION_ORIGINS` once that is set).
- **X-Forwarded-Host**: The header the nginx in the `client` container sets to the address the browser used, port included. The server compares a request's `Origin` with it, and counts it only for a loopback name or one listed in `ALLOWED_HOSTS`.
- **Media read**: A browser GET of `/api/videos/file/<name>?folder=<path>`: a thumbnail, a subtitle file, or one range of a video the player streams. The rate limit leaves it out of its count once the access check allows it.
- **Liveness and readiness probes**: `/health/live` answers while the server process runs, and the server image's Docker healthcheck calls it; the client image's healthcheck asks nginx, which answers its own `/health/live` without calling the server. `/health` and `/api/health` also ping Elasticsearch and answer 503 while it is down.
- **`ALLOWED_EXTRA_ARGS`**: The allowlist in `server/src/services/folderConfig.ts` of the only yt-dlp flags a folder's `config.json` may pass through `extraArgs`, each with a checked value shape. Every download, update, repair and channel listing also passes `--ignore-config`, so those runs read no yt-dlp configuration file.

### Tests and CI

- **Deep integration tests**: The in-process server suites in `server/src/integration/`, which run with the server's unit tests, and the client journeys. They boot the real server in-process through `createDeepServerTestEnv` (`test-infra/src/deepServerTestEnv.ts`), against the fake Elasticsearch, the mock OpenAI server, the fake yt-dlp and seeded temp folders. The CI job named Server integration is not one of them: it runs the opt-in suites against a real Elasticsearch and the pinned yt-dlp.
- **Client journeys**: The client integration tests in `client/src/__tests__/integration/`. They render the real `<App />` against that in-process server, and the only patch is a fetch proxy that sends the `/api` requests to it.
- **Fake Elasticsearch, mock OpenAI server, fake yt-dlp**: The stand-ins the deep integration tests run against: `test-infra/src/fakeElasticsearch.ts`, an in-memory HTTP server that answers 500 to a request it does not model; `test-infra/src/mockOpenai.ts`; and `scripts/fake-bin/yt-dlp`, which writes files the way the real binary does.
- **Nightly workflow**: `.github/workflows/nightly.yml`, which runs the test suites in a shuffled order to catch tests that pass only in file order.
- **Ruleset**: The GitHub ruleset on `main`, the rules a pull request must meet before it can merge. It requires three checks: `CI ok`, `dependency-review` and `Analyze (javascript-typescript)`, the CodeQL scan.
- **CI ok**: The `ci-ok` job, the last one of `.github/workflows/ci.yml`. It runs whatever happened before it and passes only when every other job passed, or was skipped because the pull request changed documentation only.
- **changes job**: The first job of `ci.yml`. It decides whether a pull request touches anything besides documentation, and the heavy jobs run only when it does.
- **Humanizer gate**: `pnpm run humanizer:gate`, which scores the listed docs for AI-writing tells against `scripts/humanizer-baseline.json` and fails on a regression.
- **Dependency hold**: An update Dependabot skips on purpose, listed in `.github/dependabot.yml` and explained in `CONTRIBUTING.md`.

