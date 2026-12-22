# Deployment (Docker)

The compose stack bundles Elasticsearch, the API server and the static web
client. The Chrome extension keeps running on the operator's machine and
talks to the server's port 3001 directly, over an HTTPS address when the
API needs a token (see step 2).

Who talks to whom in the stack (both ports are published on `127.0.0.1` only, see step 2):

```mermaid
flowchart LR
    browser["Browser"]
    extension["Chrome extension"]
    nginx["client container: nginx serves the UI<br/>and proxies /api, adding the token"]
    server["server container: the API"]
    es["elasticsearch container: search index"]
    ytdlp["yt-dlp, started by the server"]
    youtube["YouTube"]
    ai["OpenAI or DeepSeek, optional AI summaries"]
    folders["Video folders, mounted into the server"]

    browser -->|"port 3000"| nginx
    nginx -->|"/api"| server
    extension -->|"port 3001, directly"| server
    server --> es
    server --> folders
    server --> ytdlp
    ytdlp --> youtube
    ytdlp --> folders
    server --> ai
```

## Prerequisites

- Docker with the compose plugin
- Your video library reachable from the machine running the stack

## First run

1. Edit `docker-compose.yml` and set the mount:
   ```yaml
   volumes:
     - /path/to/videos:/videos
   ```
   (`/path/to/videos` is your library root. The container path must match the
   `VIDEOS_FOLDER_PATH=/videos` line in the server's `environment` list of
   the same file. That line is written out in `docker-compose.yml`, so a
   `VIDEOS_FOLDER_PATH` in `.env` has no effect.)

   **Removable drives: mount the parent, not the drive.** A bind mount is fixed
   when the container is created, so a path that points at one drive cannot see
   a drive mounted later, and the server's watch cannot help. Mount the
   directory the drives appear in and let `VIDEOS_FOLDER_PATH` glob over it:

   ```yaml
   volumes:
     - /Volumes:/volumes
   ```
   ```yaml
   environment:
     - VIDEOS_FOLDER_PATH=/volumes/*/*
   ```

   (edit the existing `VIDEOS_FOLDER_PATH=/videos` line of the `server`
   service in `docker-compose.yml`; the `.env` file does not set it)

   The container then sees every mount and unmount as it happens. Docker
   Desktop on macOS has to share the directory first (Settings, Resources,
   File sharing), which `/Volumes` is part of by default.

2. Generate an API token and set it in `.env` next to the compose file
   (the compose file reads `${API_TOKEN}`):
   ```bash
   openssl rand -hex 32
   ```
   With `REQUIRE_API_TOKEN=true` (the compose default) the API refuses all
   requests without the token. The `client` container receives the same
   `API_TOKEN` and adds the `Authorization` header to every `/api` request it
   proxies, so the web UI works without the browser ever holding the token.
   Configure the same token in the Chrome extension options: the extension
   talks to the API directly. On the machine that runs the stack, set its
   Server URL to `http://localhost:3001`. The options page saves a token
   next to a plain `http://` URL only for a loopback address (`localhost`,
   `127.0.0.1`, `[::1]`), where the request never leaves the machine. A
   browser on another machine needs an HTTPS address for port 3001, such as
   a reverse proxy that terminates TLS in front of it (list that proxy's
   host name in `ALLOWED_HOSTS`). In the extension's Folder path, give the
   path inside the server container (`/videos/<channel>`, or
   `/volumes/<drive>/<channel>` with the removable-drive mount), not the
   path on the host.
   That makes the `client` port as powerful as the token. Reaching it is
   enough to drive the whole API through the proxy: reindex the library,
   drain the download queue, rewrite a folder config. The shipped compose
   file binds both ports to `127.0.0.1` for that reason. Publish them wider
   only behind something that authenticates first, and keep `API_TOKEN` out
   of reach.

   A random website cannot send writes from a browser. Browsers add a
   `Sec-Fetch-Site` header that says where a request comes from, and nginx
   and the server both refuse a request whose header says `cross-site`,
   token or no token. Browsers send that header only to HTTPS and loopback
   addresses, though. On a plain-HTTP address in your local network (LAN),
   such as `http://nas.local:3000`, the server reads the `Origin` header
   instead. It refuses every origin except the UI's own address, a host in
   `ALLOWED_HOSTS` and the trusted origins: the dev client on `localhost` or
   `127.0.0.1` (ports 3000, 4173 and 5173), any Chrome extension (only the
   ids in `EXTENSION_ORIGINS` once that is set) and `CORS_ORIGINS`. Put
   `ALLOWED_HOSTS`, `EXTENSION_ORIGINS` and `CORS_ORIGINS` in the same
   `.env`; the stack passes them to the server. Only the variables named in
   the server's `environment` list of `docker-compose.yml` reach it. To set
   another one, such as `LOG_LEVEL` or `DOWNLOAD_CONCURRENCY`, add a line
   like `- LOG_LEVEL=${LOG_LEVEL:-}` to that list. A link or an image sends its
   GET without an `Origin`, so that GET reaches the token check. nginx adds
   the token to it. A summary GET only reads, though: only the POST that the
   video page sends makes a new summary.

   If you run a plain-HTTP proxy of your own, in front of the `client`
   container or in its place, pass the browser's `Host` header on (nginx
   `proxy_set_header Host $host`, Apache `ProxyPreserveHost On`). The
   server's Host check needs the name the browser used. That check stops DNS
   rebinding, a trick in which a hostile site makes its own domain name
   resolve to your server's address. List that host in `ALLOWED_HOSTS` too,
   unless it is loopback. Without the entry, the Host check answers 403 to
   every request. A proxy that rewrites `Host` instead gets a 403 on
   writes alone, from the `Origin` check, because the server counts an
   `X-Forwarded-Host` header only for a loopback or listed name.

   The pages the `client` container serves also refuse to load inside a
   frame on another site. A hostile page therefore cannot show the UI under
   a decoy and trick you into clicking its buttons. An iframe embed, such as
   a dashboard panel, does not work for the same reason.

3. Bring the stack up:
   ```bash
   docker compose up -d --build --wait
   ```
   `--wait` returns once every service reports healthy. Elasticsearch reports
   healthy when the cluster accepts index work. The server and the UI only
   have to answer their liveness probe, `/health/live`, and they answer it
   even while the cluster is down.
   - Web UI: `http://<host>:3000`
   - API: `http://<host>:3001` (`/health`, `/api/...`)
   - First searchable content appears after `POST /api/videos/refreshCache`
     (or the "Refresh index", pl: "Odśwież indeks", button on the status page).
     Sent to port 3001 directly, it needs the token:
     `curl -X POST -H "Authorization: Bearer $API_TOKEN" http://localhost:3001/api/videos/refreshCache`.

   AI summaries are optional. Put `OPENAI_API_KEY` or `DEEPSEEK_API_KEY` in the
   same `.env` next to the compose file: the stack passes both, together with
   `SUMMARY_PROVIDER` and `DEEPSEEK_MODEL`. With both keys set DeepSeek answers,
   unless `SUMMARY_PROVIDER` pins OpenAI. See the summary section in
   [INSTALL.md](INSTALL.md).

## Upgrades

```bash
git pull && docker compose up -d --build --wait
```

After an upgrade, check the boot log for the warning "its index predates
the current mapping". Each folder it names needs a full reindex:
`POST /api/videos/refreshCache` without `onlyMissing`, because a run with
`onlyMissing` skips every folder that already has an index.
Elasticsearch data is rebuildable at any time. The video folders are the
store of record.

### yt-dlp in the image

`server/Dockerfile` pins yt-dlp (`ARG YTDLP_VERSION`) and installs it with the
`pin`, `pin-curl-cffi` and `pin-deno` extras, yt-dlp's optional dependency
sets (`ARG YTDLP_EXTRAS`). Every library yt-dlp loads then has a fixed
version as well, and a rebuild changes nothing until you change the
argument. curl_cffi, the library that lets yt-dlp pass for a browser, is what
`impersonate: true` needs. yt-dlp-ejs and deno solve the JavaScript
challenges YouTube puts in front of a download. yt-dlp starts deno with no
permissions, so the YouTube player code that deno runs can neither open a
connection, not even to the `client` proxy that adds the token, nor read the
environment that holds the API keys. The boot log names the version:
`yt-dlp version: ...`.

### Restarts and the download queue

The queue persists its active jobs to `.queue-state.json` and re-enqueues them
on boot, so `docker compose restart` resumes interrupted work automatically:
downloads dedup against `archive.txt` and index updates are idempotent
re-scans. In the image the file lives in `/app/state`, which the compose file
mounts as the `queue-state` volume, so `docker compose down` + `up` keeps the
queue too. Drop that volume to discard it, which only cancels queued jobs;
already downloaded videos are unaffected.

### File ownership

The server runs as the unprivileged `node` user (uid 1000), in the image and
in the compose stack alike. Whatever folder you mount has to be writable by
that account. The server writes several files next to the videos:

- `.videos-index.json`: the local download index
- `archive.txt`: the dedup file that stops re-downloads
- `.unavailable.json`: the videos that failed for a reason waiting cannot fix
- the video files themselves, and `<name>.summary.txt` with
  `<name>.summary.sha256` for each AI summary
- `.videodeck-staging/`, where a metadata update stages its files
- `config.json` when you edit a channel from the console, and `list.json`
  when the channel's video list is fetched

On a Linux host, the usual fix is one command:

```bash
sudo chown -R 1000:1000 /path/to/videos
```

On a network share, map every client onto one account instead of chasing
ownership of individual files: set the share's `uid` and `gid` mount options.

## Troubleshooting

### The stack refuses to come up, and Elasticsearch is the reason

Elasticsearch is a JVM, and it is the slowest service in this stack to start.
Nothing behind it starts until it reports healthy. A node that was stopped
abruptly (Docker Desktop quit, host reboot, VM killed) recovers its translog on
the next boot, so a start that follows a hard stop takes longer than a clean
one. When the healthcheck never passes, the run ends with
`dependency failed to start` and the server stays down.

The compose file allows a start period of one minute and five minutes of
retries. That covers most boots. When it does not, ask the container what it
thinks:

```bash
docker compose ps                              # health of every service
docker compose logs elasticsearch | tail -40   # why the JVM stopped or stalled
docker inspect -f '{{.State.ExitCode}} {{.State.Health.Status}}' \
  "$(docker compose ps -q elasticsearch)"
curl -s 'http://localhost:9200/_cluster/health?pretty'
```

Two failures have a signature of their own.

**Exit code 78, with `max virtual memory areas vm.max_map_count [65530] is too
low` in the log.** That is the bootstrap check Elasticsearch runs when it binds
to a non-loopback address. Docker Desktop lowered this kernel setting in 4.25
and restored it in 4.26. Check what the engine sees. Update Docker Desktop if
the number is wrong. The command below has to print `262144`:

```bash
docker run --rm alpine cat /proc/sys/vm/max_map_count
```

**`Bind for 127.0.0.1:9200 failed: port is already allocated`.** Something else
holds the port. That is usually a local Elasticsearch from Homebrew, or a
container that belongs to another project. This names the process:

```bash
lsof -nP -iTCP:9200 -sTCP:LISTEN
```

Elasticsearch holds nothing worth keeping, so a volume left half-written costs
a reindex and nothing else. Replacing it takes three commands:

```bash
docker compose rm -sf elasticsearch
docker volume rm "$(basename "$PWD")_es-data"
docker compose up -d
```

Then `POST /api/videos/refreshCache` rebuilds the index from the folders.

### Docker itself stops answering

Some symptoms belong to Docker Desktop, not to this stack. `docker ps` hangs.
Every command times out. The engine answers nothing on its socket. Containers
that cannot reach the engine surface in the app as connect errors, so rule this
out first with one command that should return instantly:

```bash
curl -s --unix-socket ~/.docker/run/docker.sock http://localhost/_ping
```

Docker Desktop keeps its VM disk on the host, and a host volume with almost no
free space stalls writes inside the VM. The engine goes down with it. Leave
several gigabytes free, quit Docker Desktop completely
(`osascript -e 'quit app "Docker"'`), and start it again.

## Backups

The folders themselves are the source of truth. Per folder, the files worth
backing up together with the videos:

- `config.json`: channel URL + download options
- `list.json`: the channel's video list
- `archive.txt`: download dedup (losing it re-downloads re-titled re-uploads)
- `.videos-index.json`: local download-status index (rebuildable)
- `<name>.summary.txt` and `<name>.summary.sha256`: AI summaries and the
  hash of the subtitle each was made from (making them again costs a
  provider call each)

Elasticsearch volumes can be discarded and rebuilt via a full reindex.
