# Video Search App

[![CI](https://github.com/przbat-public/videodeck/actions/workflows/ci.yml/badge.svg)](https://github.com/przbat-public/videodeck/actions/workflows/ci.yml)
[![CodeQL](https://github.com/przbat-public/videodeck/actions/workflows/codeql.yml/badge.svg)](https://github.com/przbat-public/videodeck/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/przbat-public/videodeck)](https://github.com/przbat-public/videodeck/releases)

A self-hosted web app for searching and watching YouTube videos downloaded
with yt-dlp. Titles, descriptions, comments and subtitle transcripts land in
an Elasticsearch index; the browser player handles multi-language subtitles;
a server-side queue drives yt-dlp per channel. A Chrome extension enqueues
videos straight from YouTube.

- Search works when you skip Polish diacritics: `srodek` finds `środek`
- In-browser player with the downloaded subtitles
- Per-channel download settings and a queue that survives closed tabs
- Polish/English UI with a dark theme

## Screenshots

<p align="center">
  <img src="docs/screenshots/search.png" alt="Search with filters" width="48%">
  <img src="docs/screenshots/status.png" alt="Channel download console" width="48%">
  <img src="docs/screenshots/detail.png" alt="Video player with subtitles" width="48%">
</p>

> Polish documentation: [Polish version](docs/README.pl.md)

## Features

- **Video search** - full-text search over title, description, transcript and
  comments with diacritic folding; sort by relevance, date, views or likes,
  paginated results
- **Video player** - HTML5 playback with subtitles from the downloaded `.vtt`
  files
- **Details** - title, description, stats, channel, an AI summary made when
  you click "Generate summary", and the comment tree with nested replies
- **Filters** - category (per channel, from `config.json`) and channel; the
  whole search state lives in the URL, so links are shareable
- **Cache refresh** - reindex from disk without downtime (alias switching),
  with a "missing only" mode for freshly attached drives
- **Download queue** - download, update and repair jobs, parallel downloads
  with at most one per folder, pause, cancel, live progress
- **Chrome extension** - enqueue from YouTube with SSE progress and a badge
  counter
- **Responsive + dark mode** - works from phone to desktop, light/dark/system
  theme
- **Polish and English UI**

## Quickstart

1. Install dependencies for the whole workspace:

   ```bash
   pnpm install   # frozen, CI-style: pnpm run install:ci
   ```

2. Start Elasticsearch (bound to loopback; no password):

   ```bash
   docker run -d --name videodeck-elasticsearch --restart unless-stopped \
     --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
     -p 127.0.0.1:9200:9200 \
     -v videodeck-es-data:/usr/share/elasticsearch/data \
     -e discovery.type=single-node \
     -e xpack.security.enabled=false \
     -e xpack.security.enrollment.enabled=false \
     -e ES_JAVA_OPTS="-Xms1g -Xmx1g" \
     --health-cmd 'curl -fs "http://localhost:9200/_cluster/health?wait_for_status=yellow&timeout=5s" >/dev/null || exit 1' \
     --health-interval 10s --health-timeout 10s --health-retries 30 --health-start-period 60s \
     docker.elastic.co/elasticsearch/elasticsearch:9.5.1
   ```

   Run it as written. The name, the volume and the restart policy are what make
   the node survive a Docker restart without a reindex, and the health flags
   make `docker ps` show `(healthy)` once the cluster accepts work. The first
   boot takes about half a minute. Each flag is explained in the
   [installation reference](docs/INSTALL.md), along with the Homebrew and
   manual routes.

3. Create `server/.env`:

   ```
   VIDEOS_FOLDER_PATH=/path/to/videos/folder
   ELASTICSEARCH_URL=http://localhost:9200
   ```

   Several folders? Separate them with `;` or `,`. Removable-drive patterns
   and every optional variable are covered in the same reference.

4. Run the app:

   ```bash
   pnpm run dev
   ```

   Server on `http://localhost:3001`, UI on `http://localhost:3000`.

5. Index the videos once. On the film list, open the gear menu in the top
   bar and pick **"Refresh index"** (pl: „Odśwież indeks"), or call
   `POST /api/videos/refreshCache`. Large libraries take a while; progress
   shows in a toast.

## Requirements

- Node.js 24.22.3 or a later Node 24 release (corepack provides pnpm 12.4.2, pinned in `packageManager`)
- Elasticsearch 9.x (local or remote)
- Chrome 102+ (only for the Chrome extension)
- yt-dlp with ffmpeg, plus deno for YouTube's JavaScript challenges (only
  for downloads; the installation reference has the details)

## Configuration

The essentials:

| Variable              | What it does                                                                    |
| --------------------- | ------------------------------------------------------------------------------- |
| `VIDEOS_FOLDER_PATH`  | one or more folders to scan (separate with `;` or `,`)                          |
| `ELASTICSEARCH_URL`   | Elasticsearch address                                                            |
| `API_TOKEN`           | bearer token protecting `/api`; set it before exposing the server beyond loopback |
| `OPENAI_API_KEY`      | enables AI summaries, each made only when someone asks for it (`POST /api/videos/:id/summary`) |
| `DEEPSEEK_API_KEY`    | runs those summaries on DeepSeek instead; `SUMMARY_PROVIDER` pins either provider |

Either key turns summaries on, and adding the DeepSeek one is the switch: with
both present DeepSeek answers, unless `SUMMARY_PROVIDER=openai` says otherwise.

The full reference (concurrency, rate limits, CORS, host allowlist,
extension origins and more) is in the installation reference linked above.
Security implications are in the Security section below.

## Documentation

| Document                                        | Covers                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| [INSTALL.md](docs/INSTALL.md)                   | setup options, every environment variable, production builds           |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md)             | Docker deployment, upgrades, backups                                   |
| [API.md](docs/API.md)                           | HTTP endpoints, the indexing model, on-disk formats, `config.json`     |
| [DEVELOPMENT.md](docs/DEVELOPMENT.md)           | linting, tests, coverage, typing, project layout, glossary of repo terms |
| [architecture](docs/architecture/)              | typed runtime architecture diagrams                                    |
| [DESIGN.md](DESIGN.md)                          | the UI design contract; a static landing page built from the same tokens lives at [docs/landing/index.html](docs/landing/index.html) |
| [README.pl.md](docs/README.pl.md)               | this file in Polish                                                    |
| [CONTRIBUTING.md](CONTRIBUTING.md)              | workflow, quality gates, conventions                                   |
| [SECURITY.md](SECURITY.md)                      | vulnerability reporting and scope                                      |
| [CHANGELOG.md](CHANGELOG.md), [RELEASING.md](RELEASING.md) | what changed, how releases are cut                        |
| [extension README](chrome-extension/README.md)  | the extension                                                          |

## Development

```bash
pnpm run dev          # server :3001 + client :3000
pnpm run test         # unit tests: server, client and extension (vitest)
pnpm run test:e2e     # Playwright against the mocked API (first run and after every Playwright upgrade: cd client && pnpm exec playwright install chromium)
```

Lint rules, the test matrix, the coverage ratchet and the strict TypeScript
flags: [DEVELOPMENT.md](docs/DEVELOPMENT.md). The branch/PR/squash workflow
and the full verification gate are described in CONTRIBUTING.md.

## Architecture

The runtime architecture is authored as typed JSON in
[docs/architecture/](docs/architecture/) and compiled by the vendored
archify CLI (MIT) into a self-contained interactive map
(`videodeck.architecture.html` in the same directory).
`pnpm run test:scripts` validates every diagram and checks that the
committed HTML matches a fresh render, so the map cannot drift from its
source.

## Internationalization (Polish / English)

- **Client** (`client/src/i18n/`): react-i18next with `locales/pl.json`
  and `en.json` catalogs. All UI strings (pages, components, toasts, reindex
  progress, job statuses) go through `t()` with typed keys (a typo in a key
  is a TypeScript error). Polish is the default and fallback language;
  the Language section of the gear menu in the top bar saves the choice to localStorage.
  Pluralization uses i18next rules (the Polish catalog has 1 film / 2 filmy / 5 filmów forms).
- **Chrome extension** (`chrome-extension/_locales/{pl,en}/messages.json`):
  native `chrome.i18n`: `default_locale: "pl"` in the manifest,
  `chrome.i18n.getMessage` in the code, and the static HTML is translated via
  `[data-i18n]` (`src/lib/i18n.ts`). The extension follows the browser
  language (fallback: Polish).
- **Server**: API messages stay in English (stable for logs and
  tests); the client adds its own translated error prefixes.

A new key is added in `pl.json`, `en.json` (optionally in the extension's
`messages.json`); client keys are type-checked, so an inconsistency surfaces
in typecheck. Client tests run with the default Polish; E2E checks
language switching in both directions.

## Security

The server listens on `127.0.0.1` only by default, and CORS allows only
the local dev client (`localhost`/`127.0.0.1` on ports 3000, 4173 and 5173),
Chrome extensions and the origins listed in `CORS_ORIGINS`. Without
`API_TOKEN`, the API is open to local processes.

Browsers add a `Sec-Fetch-Site` header that tells the server where a
request comes from. The server answers 403 to every request whose header
says `cross-site`, with a valid token or without one. Browsers send this
header only to HTTPS and loopback addresses, though. On a plain-HTTP
address in your local network (LAN), such as `http://nas.local:3000`, the
header is missing, so the server judges the request by its `Origin` header
instead. There a write from a browser, which always carries an `Origin`,
goes through only when that `Origin` is one of these:

- the address of the UI itself;
- a host listed in `ALLOWED_HOSTS`, on any port;
- a trusted origin: the dev client ports above (any app on the viewer's own
  machine can serve a page on one of them), a Chrome extension (only the
  ids in `EXTENSION_ORIGINS`, once that is set) or an origin listed in
  `CORS_ORIGINS`.

A page on any other site cannot start a reindex or add jobs to the queue,
so list only the hosts and origins you run yourself. A link or an image
makes the browser send a GET with no `Origin` at all, and the server passes
that GET on to the token check, just like a curl request. The page that
holds the link cannot read the answer, and a summary GET only reads: it
returns the stored summary or says there is none. A new summary takes the POST
that the "Generate summary" button (pl: „Wygeneruj streszczenie") sends.

The whole decision, for a request to `/api` or `/metrics`:

```mermaid
flowchart TD
    req["Request to /api or /metrics"]
    host{"Host header is loopback<br/>or in ALLOWED_HOSTS?"}
    site{"Sec-Fetch-Site header"}
    trusted{"Origin is a trusted origin?"}
    origin{"Origin header"}
    token{"API_TOKEN set?"}
    pass["Request goes on"]
    deny["403 Forbidden"]
    unauth["401 Unauthorized"]

    req --> host
    host -->|no| deny
    host -->|"yes, or no Host header"| site
    site -->|cross-site| deny
    site -->|same-site| trusted
    trusted -->|no| deny
    trusted -->|yes| token
    site -->|"same-origin or none"| token
    site -->|"missing: curl, or plain HTTP<br/>to a non-loopback address"| origin
    origin -->|"no Origin: curl, a link, an image"| token
    origin -->|"null, or a page on another site"| deny
    origin -->|"the UI address, an ALLOWED_HOSTS host<br/>or a trusted origin"| token
    token -->|"no, and REQUIRE_API_TOKEN is off"| pass
    token -->|"yes, and the Bearer token matches"| pass
    token -->|"yes, but the token is missing or wrong"| unauth
    token -->|"no, but REQUIRE_API_TOKEN is on"| unauth
```

Additional protections:

- **Host allowlist (DNS rebinding)**: the server only accepts a `Host`
  header from loopback (`localhost`, `127.0.0.1`, `[::1]`) or from
  `ALLOWED_HOSTS`. An attacker's domain that resolves to 127.0.0.1 sends
  its own `Host` and gets a 403 before it reaches the API.
- **Server-Side Request Forgery (SSRF) via video URL**: `POST /api/folder/queue` and `/api/folder/download-video`
  accept only YouTube URLs (recognized by `shared/youtube.ts`);
  any other URL (including `file://` or IP addresses) is rejected, and yt-dlp
  always receives the canonical `https://www.youtube.com/watch?v=<id>`. A
  channel URL in `config.json` gets the same host check when it is saved
  and again before the server fetches the channel's video list. yt-dlp then
  receives the URL rebuilt from the checked host and path, never the text
  as it was written in the file.
- **yt-dlp argument allowlist**: `extraArgs` in `config.json` accepts only
  the exact flag names in `ALLOWED_EXTRA_ARGS`
  (`server/src/services/folderConfig.ts`), each with its value checked.
  Nothing else gets through. `--exec`, the cookie and credential flags,
  `--alias`, several short options written as one (`-ia`) and shortened
  long options (`--prox` for `--proxy`) never reach yt-dlp, which closes
  the way to remote code execution, cookie theft and credential leaks. For
  a flag outside the list, `PUT /api/folder/config` answers 400 and names
  the allowed flags. In a `config.json` edited by hand, such a flag is
  dropped together with its value, and the code that builds yt-dlp's
  arguments checks the list once more before yt-dlp starts. Every yt-dlp
  run (download, update, repair and channel listing) passes
  `--ignore-config`, so a `yt-dlp.conf` file in a channel folder cannot add
  options.
- **No open API on a network interface**: the server refuses to start when
  `HOST` is not a loopback address and neither `API_TOKEN` nor
  `REQUIRE_API_TOKEN=true` is set. Publishing the API to the network takes a
  token, not a forgotten variable.
- **Exact extension id in CORS**: by default (dev mode), CORS allows
  any `chrome-extension://…` because developer extensions get a new id
  each time they are loaded. Set `EXTENSION_ORIGINS` with the exact id
  (visible on `chrome://extensions`) so that the API is only called by
  your extension. Keep the list up to date: over plain HTTP, the server
  refuses an extension whose id is not on it.

For remote access, set `API_TOKEN` (and optionally `HOST=0.0.0.0` +
`ALLOWED_HOSTS`): every request to `/api` must then carry
`Authorization: Bearer <token>`. `CORS_ORIGINS` is for a page on another
port or subdomain of the API's own site that calls the API directly. A
request whose `Sec-Fetch-Site` header says `cross-site` is refused even
when its origin is listed there. Over plain HTTP, the host name the
browser uses must be loopback or listed in `ALLOWED_HOSTS`, even with a
proxy in front of the server. A proxy can pass that name on in an
`X-Forwarded-Host` header, but the server uses the header only for a
loopback or listed name. The Chrome extension has an "API token" field in
its options (pl: „Token API"); `/health` stays public for connection
tests.

Vulnerability reporting and scope: [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

## Contributing

Bugs, ideas and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and the
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md); the architecture map lives in
[docs/architecture/](docs/architecture/).
