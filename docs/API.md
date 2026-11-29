# API and file format reference

The HTTP endpoints, the Elasticsearch indexing model behind search, the
on-disk yt-dlp file layout and the per-channel `config.json` options.

## API Endpoints

### Browser requests

Every request to `/api` and `/metrics` passes the access check this section describes:

```mermaid
flowchart TD
    req["Request to /api or /metrics"]
    site{"Sec-Fetch-Site header"}
    sameSite{"Origin is a trusted origin?"}
    origin{"Origin header"}
    addr["Address the request was sent to:<br/>X-Forwarded-Host when it names loopback<br/>or an ALLOWED_HOSTS host, no address for<br/>any other name, Host when X-Forwarded-Host<br/>is missing"]
    check{"Origin names that address, is a<br/>trusted origin, or is on an<br/>ALLOWED_HOSTS host?"}
    token["Token check"]
    deny["403"]

    req --> site
    site -->|cross-site| deny
    site -->|same-site| sameSite
    sameSite -->|yes| token
    sameSite -->|no| deny
    site -->|"same-origin or none"| token
    site -->|"missing: curl, or plain HTTP<br/>to a non-loopback address"| origin
    origin -->|"missing: curl, a link, an image"| token
    origin -->|null| deny
    origin -->|"any other value"| addr
    addr --> check
    check -->|yes| token
    check -->|no| deny
```

The access check (`createAuthorizer` in `server/src/routes/http.ts`) judges where a browser request comes from before it reads the API token. Browsers add two headers for this: `Sec-Fetch-Site` tells whether the sending page belongs to the same site, and `Origin` holds the origin of that page: its scheme, host and port.

- `Sec-Fetch-Site: cross-site` (another site) gets a 403.
- `Sec-Fetch-Site: same-site` (another port, or another subdomain of that site) needs a trusted origin: the dev client on `localhost` or `127.0.0.1` (ports 3000, 4173 and 5173), an entry in `CORS_ORIGINS`, or a Chrome extension, limited to the ids in `EXTENSION_ORIGINS` when that is set.
- `same-origin` and `none` go on to the token check.

Browsers send `Sec-Fetch-Site` only to HTTPS and loopback addresses. On a plain-HTTP address in the local network (LAN), such as `http://nas.local:3000`, it is missing, and `Origin` alone decides:

- no `Origin` at all (curl, a link, an image) is allowed, and the token decides;
- `Origin: null` is refused;
- any other value must be a trusted origin, a host in `ALLOWED_HOSTS` on any port, or the address the request was sent to.

That address comes from `X-Forwarded-Host` when a proxy such as nginx in the `client` container sets it, and from `Host` when the request lacks that header. A forwarded name counts only when it is loopback or listed in `ALLOWED_HOSTS`. With any other name the request has no address to match, and only the trusted origins and the `ALLOWED_HOSTS` hosts can let it in.

### GET /health (public)

Readiness probe: pings Elasticsearch and returns `200 { status: 'ok', elasticsearch: 'ok' }`, and when Elasticsearch does not respond: `503 { status: 'degraded', elasticsearch: 'down' }`. The Chrome extension uses it in its "Test connection" (pl: „Test połączenia") button. A cluster that answers but refuses writes still gets a `200`, with `writes: 'refused'` added. That field means Elasticsearch holds a write block on the cluster or on one of the `videos_*` indices. A full disk is one example: once a node's disk passes the flood-stage watermark (95% full by default), Elasticsearch puts `index.blocks.read_only_allow_delete` on that node's indices. Search keeps working, new videos do not reach the index, and the UI shows a read-only banner. The server reads the blocks with `GET /_cluster/state/blocks`, which needs the `cluster:monitor/state` permission, while the ping needs `cluster:monitor/main`. The `monitor` cluster privilege grants both. When the Elasticsearch user the server connects as lacks `cluster:monitor/main`, the ping fails and `/health` answers the `503` above, as if the cluster were down. A role that grants the ping but not `cluster:monitor/state` gets a `200` that never carries the `writes` field. A healthy answer is cached for 5 s, so frequent polling does not load Elasticsearch. While the cluster is down or refuses writes, every probe checks again.

### GET /health/live (public)

Dependency-free liveness probe: `200 { status: 'ok' }` when the server process responds. The server image's Docker `HEALTHCHECK` calls it every 30 s. So that these calls do not fill the request log, a `200` here is counted in `http_requests_total` and writes no log line.

### GET /metrics

Prometheus: `http_requests_total` and `http_request_duration_seconds` (method/route/status labels on the counter, method/route on the histogram; unknown paths go to the `unmatched` label so as not to multiply series per URL), `download_queue_size`, and summary cost metrics: `summary_requests_total`, `summary_tokens_total`, `summary_estimated_cost_cents_total`, each labelled with the provider (`openai` or `deepseek`) and the model. The model label is the name configured on the server, not the dated snapshot name a provider response carries (`gpt-4o`, not `gpt-4o-2024-08-06`). The cost is an estimate in US cents, based on that model's approximate pricing; DeepSeek is priced at its off-peak rate. A provider response that holds no summary counts as an `error`, and its tokens are still recorded.

The endpoint sits behind the same access check as `/api` (see Browser requests): with `API_TOKEN` set, a Prometheus scrape has to send `Authorization: Bearer <token>`.

### GET /api/events

Server-Sent Events (SSE) stream of library changes. The frame a connection opens with describes the library of that moment: `revision`, the channel `folders` and the paths that are configured or remembered but `unavailable`, which is how a page says "drive unplugged" instead of dropping the channel. Every later frame repeats those fields and adds `added` and `removed` against the frame sent before it.

A client that connects late, or reconnects after a dropped connection, resyncs from its first frame, so it never has to poll the folder list. Frames are `data: <json>` blocks, and both sides parse them with the same schema (`libraryEventSchema` in `shared/schemas.ts`). An idle stream carries a `: ping` comment every 15 s; the client image's nginx closes a connection after an hour, so a reconnect is expected rather than an error.

The stream is notification only. It says which folders the library holds and what moved; the page re-reads `/api/status` and the rest of its data, and `revision` in `GET /health` and `GET /api/health` carries the same number for a client that cannot hold the stream open.

### POST /api/videos/refreshCache

Refreshes and reindexes all videos from the configured folders into Elasticsearch.

The method is POST, not GET, because starting a reindex changes server state.
A link or an image on another site makes the browser send a GET without an
`Origin`. Over plain HTTP to a LAN address, that GET carries no
`Sec-Fetch-Site` either, so the server cannot tell it from a curl call.
Every POST a browser sends carries an `Origin` (see Browser requests).

**Response:**

```json
{
  "message": "Cache refresh process started",
  "status": "ok"
}
```

**Cache on removable drives.** Each folder's index lives in Elasticsearch under an alias computed from the folder path and **survives unplugging the drive**. After swapping drives, search immediately uses the aliases of the currently attached folders (the previous drive is simply not searched), and the status page shows only the missing index per folder (`indeks ES: brak`, "ES index: missing"). Instead of a full reindex, it is then enough to call:

```
POST /api/videos/refreshCache?onlyMissing=1
```

The server then reindexes only folders without an existing index (e.g. a drive attached for the first time). Folders with a cache are skipped and keep serving search. In the web UI this is the **"missing only (use existing index)"** checkbox (pl: „tylko brakujące (użyj istniejącego indeksu)") next to the "Refresh index" button (pl: „Odśwież indeks"). A full reindex (without the parameter) remains for situations where the drive contents changed and the existing index must be rebuilt.

**Note:** This endpoint starts the indexing process in the background and returns immediately. If a reindex is already running, it returns `409` with the current status. Progress can be followed via `GET /api/videos/refreshCache/status` (the client does this itself and shows it in a toast).

### GET /api/videos/refreshCache/status

State of the ongoing (or last) reindex.

```json
{
  "running": true,
  "startedAt": "2026-09-11T12:37:47.681Z",
  "currentFolder": "/Volumes/MEDIA/example-channel-2",
  "foldersDone": 4,
  "foldersTotal": 56,
  "filesDone": 1018,
  "filesTotal": 2563,
  "indexed": 3285,
  "skipped": 8,
  "rejected": 0,
  "errors": [],
  "folderErrors": 0
}
```

`filesDone` and `filesTotal` count the `info.json` files of the current folder; the other counts cover the run as a whole:

- `indexed`: documents written;
- `skipped`: videos whose files could not be read;
- `rejected`: documents Elasticsearch refused one by one while it wrote the rest of their batch (when Elasticsearch refuses a whole batch, the folder fails instead);
- `errors`: the first 20 failure messages, each naming a folder or the run itself;
- `folderErrors`: how many folders failed, including those past the 20 messages in `errors`.

`lastError` is the last error message, and `finishedAt` appears once the run has finished. Indexing needs a video's media file (`.mp4` or `.mkv`) and its `info.json`, with or without a thumbnail. When a folder holds videos but not one of them could be read, as on a drive whose reads fail, the folder keeps the index it had and shows up in `errors`.

#### How the reindex works

Every folder has an **alias** `videos_<sha256(folderPath)[:16]>` in Elasticsearch, pointing at exactly one physical index `videos_<hash>_<timestamp>`. The reindex:

1. creates a new, empty physical index,
2. reads `info.json` from disk and writes documents in batches (`_bulk`): at most 50 documents or ~16 MB per request, because channels with tens of thousands of comments have `info.json` files of 50 MB and Elasticsearch rejects requests above 100 MB,
3. once the whole folder is written, atomically switches the alias to the new index (`_aliases`) and deletes the previous one.

Thanks to this, search works the whole time on the old index version, and an interrupted reindex (error, server restart) does not leave an empty index. At most an orphaned `videos_<hash>_<timestamp>` index remains, which is removed at the next successful reindex of that folder. Videos with the same `videoId` (duplicates on disk) go into a single document.

Comments are **not** stored in Elasticsearch as objects. Only one text field, `commentsText`, which search runs over. That field holds whole comments, in the order `info.json` lists them, and stops at 10,000,000 characters: a video with a few hundred thousand comments used to make a document larger than the 100 MB one Elasticsearch request may carry. Its later comments are left out of search. The `GET /api/videos/:id/details` endpoint reads the full comment tree from `info.json`. The `commentsText` field is not returned in search results. Node cannot hold a string longer than 536,870,888 characters (about 512 MiB), so a larger `info.json` cannot be read whole. Such a video is indexed from the start of the file only: search finds it by its title, without its description, counts or comments, and its details open with no comments.

After every download-queue job (`download`/`update`), the changed videos are indexed incrementally, so a new video is visible in search without a full reindex. A job that finishes while a reindex of the same folder runs hands its videos to that reindex instead, and they turn up in search when that reindex points the folder's alias at its fresh index. If the server stops before then, the next full reindex adds them.

**Changing the analysis requires a full reindex.** The analysis here means
the rules an index is built under: its mapping (field types and analyzers)
and what the reindex writes into it. An index keeps the mapping, the
analyzer chain and the documents it was built with, and neither an
`onlyMissing` run nor plugging its drive back in replaces it. Every new index records in
its mapping the analysis version it was built under
(`_meta.analysis_version`, 1 at present). At boot, the server logs a
warning for each folder whose index carries an older version, and the
warning names what a rebuild would bring. After an upgrade that raises the
version, call `POST /api/videos/refreshCache` without `onlyMissing`: the
new indexes get the current analysis, and the aliases switch atomically.

### GET /api/videos/search

Searches videos by phrase in the title (`title^3`), description (`^2`), subtitle transcript (`transcriptText^2`), and comments (`commentsText`). The file name is not searched: a video without a title takes one from its file name at indexing time. Text is analyzed with **diacritic folding** (custom `polish_folded` analyzer: `standard` + `lowercase` + `asciifolding` + `english_possessive`), so `srodek` finds `środek` without typing Polish characters, and `world` finds "World's" because the trailing `'s` is stripped from both the stored text and the query. Polish stemming/stop words would require the `analysis-stempel` plugin (absent from the default Docker image), so the analyzer uses only built-in components. Transcripts and comments are search-only fields; they are never returned in responses. Match snippets are cut from the first 100,000 characters of a field, so a phrase found deeper into a long comment section still returns its video, only without a snippet.

**Query parameters:**

- `q` (optional) - search phrase. A YouTube link (watch, `youtu.be`, Shorts) or a bare 11-character video id is looked up by id under the same filters, sort and paging: a link returns that video or nothing, and a bare id that matches no archived video is searched as text
- `sort` (optional) - sort order; when it is missing or unknown, a phrase ranks by relevance and an empty `q` lists the newest first:
  - `relevance` - by `_score`, the default with a phrase. Every folder is an index of its own, so the scores use term statistics (how often each word occurs) gathered across all searched folders together (`dfs_query_then_fetch`) rather than per folder
  - `date-desc` - by date, newest first, the default without a phrase
  - `date-asc` - by date, oldest first
  - `views-desc` - by view count, descending
  - `views-asc` - by view count, ascending
  - `likes-desc` - by like count, descending
  - `likes-asc` - by like count, ascending
- `category` (optional) - narrows the search to channels with this category (case-insensitive comparison). `totalCount` then applies to the category alone. A category that exists in no `config.json` returns zero results - never everything.
- `offset` (optional, default 0) - first result to return (pagination)
- `limit` (optional, default 100, max. 500) - results per page

The client appends further pages with the "Show more" button while `videos.length < totalCount`.

**Response:**

```json
{
  "videos": [
    {
      "baseName": "video_name",
      "title": "Video title",
      "description": "Description...",
      "videoPath": "video_name.mp4",
      "thumbnailPath": "video_name.webp",
      "folderPath": "/path/to/folder",
      "uploadDate": "20231201",
      "viewCount": 1000,
      "likeCount": 50,
      "channelName": "Channel name",
      "comments": []
    }
  ]
}
```

`thumbnailPath` is left out for a video with no thumbnail on disk, here and in the details, and the client draws a placeholder in its place. The thumbnail is the plain `<stem>.webp`, `.jpg`, `.jpeg` or `.png`, where the stem is the name all files of the video share, minus the extension. Without one, it is the highest numbered size that yt-dlp's `--write-all-thumbnails` wrote. The channel console (the Downloads page, `/download`) counts thumbnails by the same rule.

### GET /api/videos/categories

Categories declared in the `config.json` files of the configured folders - sorted, without duplicates (variants differing only in case are merged). Feeds the picker in search.

```json
{ "categories": ["fpv", "lego", "psychology"] }
```

The category **does not go into Elasticsearch**. Every folder has its own index alias, so the filter simply narrows the list of searched aliases to the folders with the given category. This makes `config.json` the single source of truth: changing a category works immediately and **does not require a reindex**.

The `config.json` files are read in parallel, and the folder → category map is kept in memory for 5 s (`CATEGORY_CACHE_TTL_MS`), because on an external drive a sequential read of 56 files on every search cost 0.7–3 s. A write through `PUT /api/folder/config` clears the cache immediately; a file changed by hand on disk becomes visible after at most 5 s.

### GET /api/videos/channels

The channels the search filter offers, the category of each one's folder, and the channel of every folder for the console's "search in this channel" link.

```json
{
  "channels": ["Alpha", "Beta"],
  "folders": { "/videos/alpha": "Alpha", "/videos/singles": "Somebody Else" },
  "channelCategories": { "Alpha": "fpv", "Beta": "psychology" }
}
```

`channels` holds only names a channel folder carries. A folder of single downloads (`kind: "collection"`) gathers channels from all over YouTube, so its one-off names would outnumber the real ones; they stay filterable through `?channel=` but are not offered. `channelCategories` omits a channel whose folder declares no category, and the client lists those without a header. `folders` maps every folder that has indexed videos to its most frequent channel name, which is what the console needs for its search link; the filter list comes from the channel folders alone.

The names come from one Elasticsearch aggregation over the folder path, with each folder's channel names as a sub-aggregation, and the categories are joined in from the same `config.json` read the category filter uses.

### GET /api/videos/file/:filename?folder=<path>

Serves video files (`.mp4`), thumbnails (`.webp`, `.jpg`, `.jpeg` and `.png`, numbered sizes included) and subtitles (`.vtt`, WebVTT subtitle files).

**Parameters:**

- `filename` - the file name (e.g. `video.mp4`, `thumbnail.webp`)
- `folder` (optional, recommended) - the folder the file lives in; must be one of those configured in `VIDEOS_FOLDER_PATH` (otherwise 403). Without this parameter, the file is looked up by name in Elasticsearch. A GET that names its folder, carries no body and gets past the access check does not count toward `RATE_LIMIT_MAX`. That way a page of thumbnails and a playing video do not use up the request budget the other API calls need. A read without `folder`, or one that is refused, still counts.

**Caching:** `.mp4` videos and thumbnails get `public, max-age=31536000, immutable`, because no job of the app writes new bytes under a media or thumbnail name that already exists. The name does not change with the content, though: a file replaced by hand, or deleted and then downloaded or repaired again under its old name, keeps showing the old version in a browser that cached it, until the browser drops it from its cache or the user forces a full reload. A `.vtt` is `no-cache`, since a metadata update can replace it under the same name, and it is sent without its cue settings (the position and alignment hints after each cue's timing, which pinned YouTube's automatic captions to the left edge). Anything else (`.info.json`, `.description`, `.srt`) keeps the `no-store` of the rest of the API.

### GET /api/videos/:baseName/details

Returns detailed information about a video together with its comments. The title, description, date, counts and channel come from the video's document in the index, the same values search shows, so an `info.json` edited outside the app shows its new values once its folder is indexed again. Only the comments are read from `info.json`: the answer holds the first 50 top-level comments, each with its replies, and `commentCount` counts the top-level comments.

**Parameters:**

- `baseName` - the base file name without extension

**Response:**

```json
{
  "details": {
    "title": "Video title",
    "description": "Full description...",
    "uploadDate": "20231201",
    "viewCount": 1000,
    "likeCount": 50,
    "channelName": "Channel name",
    "comments": [
      {
        "id": "comment_id",
        "author": "Comment author",
        "text": "Comment text",
        "like_count": 10,
        "timestamp": 1701446400,
        "replies": []
      }
    ],
    "commentCount": 25,
    "videoPath": "video_name.mp4",
    "thumbnailPath": "video_name.webp",
    "folderPath": "/path/to/folder"
  }
}
```

### GET /api/videos/:baseName/summary

Returns the AI summary stored beside the video's subtitles. It never calls a summary provider and never writes a file. A GET must only read here, because an image tag on any website can make the browser send one (see `POST /api/videos/refreshCache`).

**Response:** `{ "status": "ready", "summary": "..." }`, plus `"truncated": true` when the subtitle text was cut to fit the model, or `{ "status": "none", "canGenerate": true }` when nothing current is stored. `canGenerate` turns `false` once no provider is configured (no key, or `SUMMARY_PROVIDER` pinned to one whose key is missing), and the video page then shows no summary section. A stored summary counts as current while the subtitle still holds the words it was made from: the digest file `<baseName>.summary.sha256` keeps a sha256 hash of those words, so re-timed cues or new file times leave the summary valid. One saved before digest files existed is current while its file is at least as new as the subtitle file. Unknown videos get 404 `Video not found`, videos without subtitles 404 `Subtitle not found`.

### POST /api/videos/:baseName/summary

Makes the summary, saves it and returns it in the `ready` shape. It takes no body. The UI sends it from the "Generate summary" button (pl: „Wygeneruj streszczenie"), and on a plain-HTTP LAN address the access check lets a browser's POST through only from a trusted page (see Browser requests). When a current summary is already stored, it comes back without a provider call. A second POST for the video that arrives mid-call waits and gets the same answer. No configured provider means 503, a provider error 500, and the 404s match the GET.

The summary text goes to `<baseName>.summary.txt`. When the input had to be shortened for the model, a truncation marker, `<baseName>.summary.truncated`, sits beside it. `<baseName>.summary.sha256`, the digest file, holds the sha256 of the subtitle text the prompt came from, taken before any cut. An answer that stopped at the model's output limit also comes back with `"truncated": true`, and it is never saved. Only this endpoint moves the `summary_*` metrics.

How the video page reads and makes a summary:

```mermaid
sequenceDiagram
    participant Page as Video page
    participant Server
    participant Folder as Channel folder
    participant AI as Summary provider
    Page->>Server: GET /api/videos/:baseName/summary
    Server->>Folder: read summary.txt and the digest file
    Server->>Folder: read the subtitle and hash its text
    alt the digest matches the subtitle text, or with no digest file summary.txt is not older than the subtitle
        Server-->>Page: ready, with the stored summary
    else no current summary
        Server-->>Page: none, with canGenerate
    end
    Page->>Server: POST /api/videos/:baseName/summary, from Generate summary
    alt a current summary is stored
        Server-->>Page: ready, with the stored summary
    else no current summary
        Note over Server: a second POST for this video waits for this call
        Server->>AI: the subtitle text, cut to fit the model if needed
        AI-->>Server: the summary
        opt the answer did not stop at the output limit
            Server->>Folder: write summary.txt, write or remove the truncation marker, write the digest file
        end
        Server-->>Page: ready, with the new summary
    end
```

### Downloading from YouTube (`/api/folder/*`)

Endpoints for managing a channel folder (all require a `folderPath` from the `VIDEOS_FOLDER_PATH` list):

| Endpoint                                                | Description                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/status`                                       | List of folders and their `config.json`                                                                                                                |
| `PUT /api/folder/config`                                | Writes `config.json` (`{ folderPath, config: { channelUrl, category, ... } }`)                                                                         |
| `POST /api/folder/download-playlist`                    | `yt-dlp --flat-playlist -j` → `list.json`; an incomplete listing (`raise_incomplete_data`) fails with 500 and leaves `list.json` as it was. A request that arrives while the folder's listing runs waits for it and gets the same answer |
| `GET /api/folder/list-exists?folderPath=`               | Whether `list.json` exists                                                                                                                             |
| `GET /api/folder/list?folderPath=`                      | Contents of `list.json` + download statuses (from the folder index); a collection (`kind: "collection"`) lists its folder index instead, newest upload first |
| `GET /api/folder/summaries[?folderPath=]`               | Counts per folder for the channel console (`videos`, `downloaded`, `notDownloaded`, `unavailable`, `stale`, `newestUpdate`); every folder, cached 5 s, or one folder read fresh (the console asks for it when a job of that folder finishes) |
| `GET /api/folder/video-downloaded?folderPath=&videoId=` | Whether the video is downloaded                                                                                                                        |
| `GET /api/folder/state?folderPath=&filter=`             | Per-video state of the whole folder: what each video has on disk (video, thumbnail, description, subtitle languages, comments), what it is still missing, the videos only on disk (`orphans`) and how far `archive.txt` has drifted. `filter` is `all` (default), `incomplete`, `orphan` or `not-downloaded`; `counts` are always the unfiltered ones |
| `GET /api/folder/video-state?folderPath=&videoId=`       | One video's state, for the detail panel. `known: false` means neither the catalog nor the folder index holds that id |
| `POST /api/folder/archive/reconcile`                    | `{ folderPath, method: "add" \| "remove" \| "rebuild", videoIds? }` → `{ added, removed, unchanged, drift }`. `rebuild` and a `remove` without ids follow the disk, and both answer 409 while the folder holds no `.info.json` (a drive that is away) |
| `POST /api/folder/repair`                               | `{ folderPath, method: "sidecars" \| "comments", videos: [{ videoId }] }` → `202 { jobs, skipped }`. Queues `repair` jobs: `--skip-download` with the folder's sidecar flags (sidecars are the files yt-dlp writes beside the video: `info.json`, description, thumbnail, subtitles) and no `--download-archive`, so a subtitle that never arrived is actually fetched. `sidecars` runs with `--no-overwrites`: files already on disk stay as they are and only the missing ones are written. `comments` also refreshes the comment section, through the same staging directory and merge as an `update` (see "Refreshing what is already archived"). At most 40,330 videos per request; a larger one gets a 400 |
| `POST /api/folder/rebuild-index`                        | Rebuilds the folder index from disk and adds the videos it found to `archive.txt`; it never removes an archive line (`archive/reconcile` does) |
| `POST /api/folder/queue`                                | Adds jobs to the queue: `{ folderPath, type: "download" \| "update", videos: [{ videoId, videoUrl?, title? }], force? }` → `202 { jobs, skipped }`; at most 40,330 videos per request, and past that the answer is 400 |
| `GET /api/folder/queue?folderPath=`                     | Queue state (`queued/running/done/error/cancelled`, progress, log tail)                                                                                |
| `POST /api/folder/queue/pause?paused=1`                 | Pauses the queue; `?paused=0` resumes it → `{ paused }`                                                                                                |
| `DELETE /api/folder/queue/finished`                     | Drops the finished (done/error/cancelled) jobs the queue keeps in memory → `{ cleared }`                                                               |
| `DELETE /api/folder/queue/:jobId`                       | Cancels a job (kills the process if running)                                                                                                           |
| `DELETE /api/folder/queue?folderPath=`                  | Cancels all jobs of a folder                                                                                                                           |
| `POST /api/folder/download-video`                       | Single download with an SSE stream (used by the Chrome extension); the job goes to the queue anyway, and closing the connection does not stop the download. When `.videos-index.json` already lists the video, the answer is "Already downloaded" (`downloadComplete`) and no job starts |

**The download queue** runs server-side (`server/src/services/downloadQueue.ts`): jobs are not tied to the HTTP request, so closing the tab does not stop `yt-dlp`. Three job types exist: `download` (whole video), `update` (metadata of a video already on disk) and `repair` (only the sidecar files the folder's config asks for, `--skip-download`, never the media and never `--download-archive`; a sidecar repair also passes `--no-overwrites`, so it only adds what is missing). Downloads have their own limit; updates and repairs share a second one, because both run `--skip-download` and write only under an existing stem. Neither appends to `archive.txt`, so neither needs the folder to itself.

**Refreshing what is already archived.** An `update` and a comment repair (`method: "comments"`) ask yt-dlp for what YouTube serves today, which can be less than what the channel folder already holds. So neither writes over the archived files. Their output goes to a hidden staging directory, `.videodeck-staging/<jobId>/` inside that folder, and the server merges it into the archived files (`server/src/services/refreshStaging.ts`) by these rules:

- The comment section becomes the union of the archived and the fresh list, matched by comment id. The fresh copy of a comment wins, but it keeps the archived publish time.
- A top-level `info.json` field the run did not bring stays, and a missing or blank description never replaces a real one.
- A subtitle or a description file that came back byte for byte the same is not touched.
- An archived thumbnail stays; only a missing one is filled in, and the same goes for a live chat replay.
- Partial and unknown files are dropped.
- Subtitles follow their source. Anything may replace machine captions, but an archived human track is replaced only by a human track. The archived `info.json` lists the human tracks under `subtitles`, and the merge keeps that list as a union by language. Machine captions therefore never overwrite a human track, whether YouTube removed the human track or the folder's `--no-write-subs` skipped it.
- An archived subtitle whose source cannot be told, because there is no readable archived `info.json` to ask, stays too. The `info.json` the merge takes in place of the archived one records that subtitle in `_videodeck_kept_subtitles`.

A few cases work differently. An `info.json` above 128 MiB, or one the server cannot read, is kept, and the video stays as out of date as it was. An archived `info.json` that does not parse is copied aside to `<stem>.info.json.unparseable-<time>` and replaced by the fresh one. A run whose files name another video fails and keeps every file; that can only happen when two videos share one file name, which only the older names without an id allow. A run that fails, or a job cancelled before its merge, leaves the archived files untouched. A comment refresh whose later comment pages YouTube refused (yt-dlp exits with 1, and the fresh `info.json` lacks `comment_count`) is merged instead of retried. Staging directories left by a previous server process are removed at boot.

The path of one update or comment repair:

```mermaid
flowchart TD
    job["update, or repair with method comments"]
    stage["yt-dlp writes into the job's staging directory,<br/>.videodeck-staging/jobId"]
    ran{"Run failed, or job cancelled before the merge?<br/>A comment refresh YouTube cut short<br/>counts as a run that ended well"}
    same{"Neither the archived nor the fresh<br/>info.json names another video?"}
    merge["Merge into the channel folder<br/>by the rules above"]
    kept["Job fails, archived files kept as they were"]
    untouched["Archived files left untouched"]
    dropped["Job's staging directory removed"]
    clean["Job's staging directory removed"]
    index["Folder index refreshed,<br/>video indexed for search"]

    job --> stage --> ran
    ran -->|yes| untouched --> dropped
    ran -->|no| same
    same -->|yes| merge
    same -->|no| kept
    merge --> clean
    kept --> clean
    clean --> index
```

**The app decides what to download, not `archive.txt`.** A `download` for a video the folder index already has is skipped with `already downloaded`, and `update`/`repair` for a video the index lacks are skipped with `not downloaded`. An `update` or `repair` of a video whose file name holds a `$` is skipped with `unsafe file name`: yt-dlp expands environment variables (such as `$API_TOKEN`) in its output template, so the server never runs it on such a stem. The archive is a file plain `yt-dlp` runs write as well, and a video whose files were deleted stays in it, so "the archive lists it" and "the disk holds it" are different questions. `POST /api/folder/archive/reconcile` is what brings the two back together.

**Videos YouTube will not hand over are refused before a job exists.** Two sources answer "can this download succeed". The catalog carries the `availability` of the channel listing, where `subscriber_only` and `premium_only` are skipped as `members-only` and `premium-only`. The folder carries `.unavailable.json`, where the queue writes a failure that waiting cannot fix (`members-only`, `private`, `removed`, `geo-restricted`, `age-gate`) and keeps it for 30 days, or until a download of that video succeeds and clears it. `no-space` and `bot-wall` never enter the record: they describe the disk or the session, not the video. A skipped video comes back in `skipped` with the code as its `reason`, which the client translates through its own catalogs, and `force: true` in the request body queues one anyway.

The check only covers the `download` path. `update` and `repair` work on a file that is already on disk, so a failure there is about the files the operator asked to refresh, and it stays visible as a job error. `GET /api/folder/summaries` counts the affected videos as `unavailable`, apart from `notDownloaded`: a members-only video is not a download waiting to happen.

At most `DOWNLOAD_CONCURRENCY` downloads run in parallel (default 2) and only one per folder, because each appends to that folder's `archive.txt`. Metadata jobs (`update` and `repair`) are capped at `UPDATE_CONCURRENCY` (default 2), and several of them may share one folder, since each writes only under its own stem. What runs one at a time per folder is the folder index refresh after a job, so parallel jobs do not overwrite each other's `.videos-index.json`. Every other write of that file waits its turn the same way, including a rebuild and a collection read that adds new videos, so none of them saves over an entry another one has just added. When raising this limit, remember that every `yt-dlp` process (especially with `--write-comments`) means many requests to YouTube from a single IP address; 429 errors or a sign-in prompt are a signal to go back to a smaller value. The client polls `GET /api/folder/queue` every 1.5 s, only when there is something in the queue. The queue persists across server restarts: active jobs are re-enqueued on boot and the paused state is kept (`.queue-state.json`).

How a queued job gets a slot:

```mermaid
flowchart TD
    queued["Queued job"]
    paused{"Queue paused?"}
    type{"Job type"}
    dslot{"Fewer than DOWNLOAD_CONCURRENCY<br/>downloads running, and none<br/>in this folder?"}
    mslot{"Fewer than UPDATE_CONCURRENCY<br/>updates and repairs running?"}
    wait["Waits in the queue"]
    run["yt-dlp runs"]
    hook["Folder index refresh,<br/>one at a time per folder"]
    search["Changed videos indexed<br/>in Elasticsearch"]

    queued --> paused
    paused -->|yes| wait
    paused -->|no| type
    type -->|download| dslot
    type -->|"update or repair"| mslot
    dslot -->|yes| run
    mslot -->|yes| run
    dslot -->|no| wait
    mslot -->|no| wait
    run -->|"the run ended well"| hook --> search
```

**Two kinds of jobs:**

- `download` - a full download with `--download-archive archive.txt`; a video whose id is already in `archive.txt` is not downloaded a second time, even if its title changed on YouTube. Its files are named `<upload_date>_<title>_<id>`, and `--restrict-filenames` limits them to plain ASCII characters (no Polish letters, no spaces). Without the id, two titles from one day that differ only in such letters or in punctuation, or only in upper and lower case where the file system ignores case, would share a name. Older files keep their `<upload_date>_<title>` names and work beside the new ones.
- `update` - metadata only (`--skip-download`) for the **existing** base file name, so no second set of files appears under a new title. It writes into `.videodeck-staging/<jobId>/` (`-o ".videodeck-staging/<jobId>/<baseName>.%(ext)s"`), and the server merges the result into the archived files (see "Refreshing what is already archived").

**Folder index** (`server/src/services/folderIndex.ts`): every folder holds a hidden `.videos-index.json` file (`videoId → { baseName, videoFile, infoMtime, title, subtitleLangs, hasComments, hasDescription, hasThumbnail, videoBytes, infoBytes }`) plus yt-dlp's `archive.txt` and, once a download fails for a reason that waiting cannot fix, `.unavailable.json` (`videoId → { code, at }`). Version 2 added the per-file facts; an index written by an older build is rebuilt on the next read, which costs one full scan per folder and loses nothing, because the file is derived from disk state. Those facts are what `GET /api/folder/state` answers from, without walking the folder per video. Both files are built from disk on first use and updated incrementally after every job, so `GET /api/folder/list` no longer parses all `info.json` files. Building them never parses an `info.json` that yt-dlp wrote in full: yt-dlp writes the id and the title first, so the first bytes give both, and a scan that stops at the first comment tells whether comments and a description are there. Only a file whose first key is not the id is parsed once in full, to find its id. After manually deleting files from the folder, call `POST /api/folder/rebuild-index`. A rebuild only ever adds lines to `archive.txt`, so to make the deleted videos downloadable again, follow it with `POST /api/folder/archive/reconcile` with `method: "remove"` and their `videoIds`. Avoid `rebuild` there: it also drops the lines of videos the index cannot read (a `.webm`, a video without its `info.json`). A collection has no jobs to trigger that refresh, so every read of its list or counts first adds the `info.json` files the index has never seen, whatever their mtime (yt-dlp runs in a terminal, files moved in from another folder).

## yt-dlp file format

The app expects the following file structure in the folder. `video_name` stands for the stem, the part of the name that all files of one video share: `<upload_date>_<title>_<id>` for new downloads, or `<upload_date>_<title>` for files downloaded before the id became part of the name:

```
folder/
├── video_name.description      # Video description (required for search)
├── video_name.mp4              # Video file
├── video_name.webp             # Thumbnail
├── video_name.info.json        # Metadata (title, stats, comments)
├── config.json                 # Channel configuration and download options (see below)
├── list.json                   # Channel video list (yt-dlp --flat-playlist)
├── archive.txt                 # yt-dlp archive (youtube <id>) - protects against duplicates
├── .videos-index.json          # Index of downloaded videos (generated automatically)
└── .videodeck-staging/         # Parent of the staging directories of running metadata refreshes, one <jobId>/ per job: each is removed when its job ends, the empty parent at the next boot
```

The app automatically scans all configured folders and indexes files meeting the criteria above.

### config.json - per-folder channel configuration and download options

```json
{
  "channelUrl": "https://www.youtube.com/@channel",
  "category": "fpv",
  "maxHeight": 1080,
  "subLangs": ["pl", "en"],
  "writeComments": false,
  "extraArgs": ["--no-playlist"]
}
```

| Key                   | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `channelUrl`          | -        | Channel address; `list.json` is generated from it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `kind`                | `"channel"` | `"collection"` marks a folder of single downloads (browser extension, yt-dlp in a terminal): no `channelUrl` and no `list.json`. Its video list and counts come from the folder index, and the channel console shows neither the channel warnings nor the playlist and download actions for it. The config form sets it with the "Kolekcja pojedynczych pobrań" box |
| `category`            | -        | Channel category (max. 64 characters, single line); allows narrowing the search to one topic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxHeight`           | `2160`   | Maximum video height (144-4320). Prefers h264/aac in mp4, then any codec                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `subLangs`            | `["en"]` | Subtitle languages for `--sub-lang` (`pl`, `en`, `en.*`, `all`). An empty array disables subtitles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `writeComments`       | `true`   | Whether to download comments (`--write-comments`) - they are indexed for search                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `extraArgs`           | `[]`     | Extra yt-dlp flags appended after the built-in ones, e.g. `["--no-playlist"]` (separate entries as in argv, no quotes). Only the exact names in `ALLOWED_EXTRA_ARGS` (`server/src/services/folderConfig.ts`) are accepted, each with a checked value: the sleep and rate limits, `--retries`, `--match-filter`, `--no-playlist`, `--no-warnings` and the `--no-write-*` switches. For anything else `PUT /api/folder/config` answers 400 and names the allowed flags. A hand-edited file drops the entry together with its value, and the code that builds yt-dlp's arguments refuses it again before yt-dlp starts |
| `impersonate`         | `false`  | Adds `--impersonate chrome`, impersonating a browser without cookies (no cookie flag is accepted in `extraArgs`); helps when YouTube responds with 429 or treats the server as a bot                                                                                                                                                                                                                                                                                                                                                                                                     |
| `concurrentFragments` | `1`      | Number of parallel download fragments (`-N`, 1-16); higher values speed up downloads because YouTube throttles a single connection                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sponsorblockRemove`  | `false`  | Adds `--sponsorblock-remove sponsor,selfpromo,interaction`, cuts sponsor segments at download time (ffmpeg, cuts at keyframes without re-encoding)                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Missing keys fall back to their defaults (`GET /api/status` returns them in `downloadDefaults`). Invalid values in a hand-edited file are ignored, and `PUT /api/folder/config` rejects them. Options are read at the moment a job is added to the queue. The UI editor (status page) lets you set them without editing the file by hand.

### Adding subtitles in another language (without re-downloading)

To pull in, say, Polish subtitles next to the English ones for an already downloaded channel:

1. In the channel's `config.json` set `subLangs: ["en", "pl"]` and add to `extraArgs`:
   `["--no-write-comments", "--no-write-info-json", "--no-write-thumbnail", "--no-write-description"]`
   Updates will then download **only subtitles**: no comments (the slowest part)
   and no overwriting of `info.json` (existing comments and metadata stay untouched).
2. In the channel's section on the status page, click **"Update all"** (pl: „Aktualizuj wszystkie") or **"Update old"** (pl: „Aktualizuj stare")
   for videos older than a month), the queue downloads the new `.pl.vtt` files under the existing
   file names.
3. The new subtitles are visible in the player immediately (the details endpoint reads the `.vtt` files from disk)
   No reindex needed. You can raise the pace with the `UPDATE_CONCURRENCY` variable (default: 2 parallel).
   Once done, clear `extraArgs` if you want to go back to full updates.
