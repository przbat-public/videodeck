# Installation and configuration

The full setup walkthrough: Elasticsearch options, environment variables,
removable-drive folder patterns, production builds and type checking. The
README's quickstart covers the happy path in three commands; come here for
the rest.

## Setup

1. Install dependencies for the whole pnpm workspace (backend, frontend,
   Chrome extension, shared contract and test infrastructure):

```bash
pnpm install          # or: pnpm run install:ci for a frozen CI-style install
```

2. Start Elasticsearch:

**Option A: Docker (recommended)**

First make sure Docker Desktop is running:

- On macOS: open the "Docker Desktop" app from the Applications folder or use Spotlight (Cmd+Space → "Docker")
- Check that Docker works: `docker ps` (should run without errors)

Then start Elasticsearch (ports bound to loopback; there is no password, so ES must not be reachable from the network):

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

Only the API port is published. Keep it that way. A single node has nobody to
talk to on the transport port, so that one stays inside the container.

The flags that carry weight:

- `--name` plus `-v videodeck-es-data:...` keep the container addressable and
  the index on disk. Replacing it then costs seconds, not a reindex.
- `--restart unless-stopped` brings the node back with Docker. An explicit
  `docker stop` still keeps it down.
- `--log-driver json-file` and the two `--log-opt` flags cap the log at five
  files of 10 MB. Without them it grows for as long as the node runs, on the
  disk that holds the index. The driver is named because the two options
  are settings of the json-file driver: a Docker daemon whose default driver
  is journald, as on NixOS, refuses them, and the node never starts. Docker
  reads all three flags only when it creates the container. A container you
  started before these flags were part of the command keeps its old log
  settings until `docker rm -f videodeck-elasticsearch` and a fresh run of
  the command above.
- `ES_JAVA_OPTS` holds the JVM at 1 GB. Without it the image claims half of the
  Docker VM. Two nodes started that way are what the OOM killer ends.
- The four health flags let `docker ps` answer the question that matters while
  the JVM boots.

Avoid the Run button in Docker Desktop. It passes no settings at all. The node
comes up with security enabled and no published port. The container looks fine
in the dashboard. The app answers `elasticsearch: "down"`, because nothing
listens on 9200.

**Option B: Homebrew (macOS)**

If you prefer to install Elasticsearch locally without Docker:

```bash
brew install elasticsearch
brew services start elasticsearch
```

**Option C: Download and manual installation**

Per the [official Elasticsearch documentation](https://www.elastic.co/guide/en/elasticsearch/reference/current/install-elasticsearch.html).

**Checking whether Elasticsearch is running:**

```bash
docker ps --filter name=videodeck-elasticsearch
curl http://localhost:9200
```

You should see a JSON response with information about Elasticsearch, and the
container should report `(healthy)`. That word means the cluster accepts index
work, not just that the process is alive. A first boot takes about half a
minute, and a node that was killed uncleanly spends longer on its translog
recovery before it gets there.

3. Configure environment variables:

Create a `server/.env` file. The server loads it from its own directory:
`import 'dotenv/config'` at the top of `src/index.ts` reads `.env` from the
working directory, which is `server/`. A `.env` at the repository root is
ignored, and test runs read neither file:

```bash
VIDEOS_FOLDER_PATH=/path/to/videos/folder
ELASTICSEARCH_URL=http://localhost:9200
```

Example for a single folder:

```
VIDEOS_FOLDER_PATH=/Volumes/MEDIA/example-channel
ELASTICSEARCH_URL=http://localhost:9200
```

Example for multiple folders (separated by semicolon or comma):

```
VIDEOS_FOLDER_PATH=/Volumes/MEDIA/folder1;/Volumes/MEDIA/folder2;/Volumes/MEDIA/folder3
ELASTICSEARCH_URL=http://localhost:9200
```

A folder written out in full, as in these examples, has to exist when the server starts: a missing one stops the startup, and the error message says whether the path looks like a typo or like a drive that is not mounted.

**Folders on removable drives**: instead of swapping lines each time you swap the drive, use a glob pattern. `*` matches one path segment, and a directory containing `config.json` or `*.info.json` is treated as a channel folder:

```
VIDEOS_FOLDER_PATH=/Volumes/*/*
```

This single line finds all channels on every currently mounted volume. A drive that is absent simply contributes no folders: the server starts anyway, warns when no folder at all matches, and picks the folders up when the drive comes back. The server's file watcher sits on `/Volumes` and on the top level of each drive, never inside a channel, so downloads do not wake it. Drives coming and going show up right away. A new channel folder does too, unless it stays empty for a while before its first `config.json` or `*.info.json` arrives. Such a folder waits for the scan that runs every minute anyway. That scan is also how the server notices network shares, which send no file events. You can mix patterns with literals (`~/` expands to the home directory):

```
VIDEOS_FOLDER_PATH=/Volumes/MEDIA/example-*;/Volumes/MEDIA/*;/Users/<user>/Downloads/youtube/youtube-chrome
```

Optional variables:

```
DOWNLOAD_CONCURRENCY=2      # max. number of parallel yt-dlp downloads (default 2, at most one per folder)
UPDATE_CONCURRENCY=2        # max. number of parallel metadata updates (default 2, no per-folder limit)
DOWNLOAD_MAX_ATTEMPTS=3     # how many times to retry a failed yt-dlp (30 s backoff; YouTube 429 etc.)
LOG_LEVEL=info              # log level: info (default), warn, error, silent
OPENAI_API_KEY=sk-REPLACE-ME  # key for AI summaries, each made only when someone asks for it (POST /api/videos/:id/summary)
DEEPSEEK_API_KEY=sk-REPLACE-ME  # the same summaries on DeepSeek; with both keys set this one wins
SUMMARY_PROVIDER=deepseek   # pin the provider: openai or deepseek (default: whichever key is present)
DEEPSEEK_MODEL=deepseek-v4-pro:high  # model and reasoning effort as `name` or `name:effort` (default deepseek-flash)
DEEPSEEK_BASE_URL=https://api.deepseek.com  # DeepSeek endpoint (only for a gateway or a test)
HOST=127.0.0.1              # server bind address (defaults to loopback)
API_TOKEN=secret            # bearer token protecting /api (see the Security section in the README)
CORS_ORIGINS=http://localhost:8080  # extra same-site browser origins (another port or subdomain), comma-separated; a request whose Sec-Fetch-Site header says cross-site is refused even when listed
ALLOWED_HOSTS=nas.local,192.168.0.10  # extra host names or IP addresses allowed in the Host header (needed with HOST=0.0.0.0); over plain HTTP, where browsers send no Sec-Fetch-Site header, a browser Origin on these hosts is trusted too, on any port
EXTENSION_ORIGINS=chrome-extension://abcdefghijklmnop  # exact extension id the server trusts (without it: any chrome-extension://); an outdated id, left over after the extension got a new one, locks the extension out over plain HTTP
RATE_LIMIT_MAX=2000         # HTTP request limit per time window per client IP address (default 2000; a file read, such as a thumbnail, a video or a subtitle, does not count when it names its folder and passes the origin and token checks)
RATE_LIMIT_WINDOW_MS=600000 # rate-limit window length in ms (default 10 minutes)
```

**Note:**

- If Elasticsearch runs on a different host or port, update `ELASTICSEARCH_URL` accordingly.
- **AI summaries run on OpenAI or DeepSeek.** Set one key and that provider answers; with both set DeepSeek wins, because adding its key is the switch. `SUMMARY_PROVIDER` pins the choice either way, and a pinned provider whose key is missing answers `503` instead of spending the other account. Viewing costs nothing. Opening a video page reads the stored summary and calls no provider; pressing "Generate summary" (pl: „Wygeneruj streszczenie") sends the one `POST` that makes it, and a server without a key offers no such button. One provider call has a 60 s timeout, and a summary of a long video can take half a minute to make. Summaries are cached next to the subtitles as `<name>.summary.txt`. Beside it, `<name>.summary.sha256` holds a sha256 hash of the subtitle text. A subtitle with the same words keeps its summary, even when its cues are re-timed or the file is copied, and a subtitle with new words brings the button back.
- **`DEEPSEEK_MODEL` picks the model and how hard it thinks.** The value is a model name, or `name:effort` where effort is `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. `deepseek-v4-pro:high` runs that model with thinking mode on at high effort; a bare `deepseek-flash` (the default) keeps thinking off, which is cheaper and enough for a summary, and `deepseek-flash:none` says so out loud. DeepSeek folds the words into three levels, so `low` and `minimal` are the same request. A colon that is not one of those words stays inside the model name, which leaves room for gateway tags like `qwen3:32b`.
- If you use Docker and get a "Cannot connect to the Docker daemon" error, make sure Docker Desktop is running.
- After starting the server for the first time, you must manually call the `POST /api/videos/refreshCache` endpoint to index videos into Elasticsearch (this may take a while depending on the number of videos). Do the same, without `onlyMissing`, after an upgrade that changes the index mapping or analysis: the boot log then names each folder whose index is older than that change (see [docs/API.md](API.md)).
- **Keep yt-dlp up to date**: YouTube regularly breaks older versions. yt-dlp recommends the `nightly` channel (stable tends to be "stale and prone to external breakage"); the version is shown in the server startup log (`yt-dlp version: ...`), and when downloads start failing with "Sign in to confirm you're not a bot"/429 errors, the first thing to try is `yt-dlp -U` or the `nightly` channel. In a channel's `config.json` you can also enable `impersonate: true` (browser impersonation, without cookies).
- **`impersonate: true` needs curl_cffi**, the library that lets yt-dlp pass for a browser. Homebrew's yt-dlp does not ship it, and every job of such a channel then fails with `Impersonate target "chrome" is not available`; `pipx install "yt-dlp[default,curl-cffi]"` installs a yt-dlp that has it. The JavaScript challenges YouTube puts in front of a download need yt-dlp-ejs, which the `default` extra includes, and a JavaScript runtime. yt-dlp finds `deno` on PATH by itself (`brew install deno`, or the `deno` extra). The Docker image ships all of these at pinned versions ([DEPLOYMENT.md](DEPLOYMENT.md)).


## Production builds and type checking

### Production build

**Backend:**

```bash
pnpm run build:server
cd server && pnpm run start:prod
```

The build uses `server/tsconfig.build.json` (without tests and `test-utils.ts`). Because the server also compiles the shared types from `shared/`, `rootDir` points at the repo root and the output lands in `server/dist/server/src/index.js`. `start:prod` and the `main` field in `package.json` already account for this.

**Frontend:**

```bash
pnpm run build:client
cd client && pnpm run preview
```

**Chrome extension:**

```bash
pnpm run build:extension   # esbuild → background/content/popup/options.js
```

The generated `chrome-extension/*.js` files are not committed (gitignore), so
after cloning the repo, the extension must be built before loading it into
Chrome.

### Type checking (no emit)

```bash
pnpm run typecheck                        # all three projects
cd server && pnpm run typecheck           # tsconfig.json (code + tests)
cd client && pnpm run typecheck           # tsconfig.json + tsconfig.node.json (vite.config.ts)
cd chrome-extension && pnpm run typecheck # src/ + shared/api.ts (shared contract)
```
