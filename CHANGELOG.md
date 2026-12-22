# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **A forged document in Elasticsearch no longer steers the server's
  reads.** The details, comments, summary and file routes act on the path a
  search hit points to, and Elasticsearch takes writes from anyone who
  reaches it. A document someone wrote there could have the server read an
  info.json anywhere on the disk, pay to summarize a file outside the
  library and write the result there. A lookup of a single video now
  passes on only a hit that parses as a video, sits in a configured folder,
  has a stem (the file name without its extension) of one path segment
  (not `.` or `..`, no backslash or NUL byte, 200 characters at most) and
  names either no subtitle or one of its own stem; anything else answers
  404 with a warning. A full Refresh index rewrites what an older build
  stored, such as a document that no longer parses or one holding another
  stem's captions. A hand-named file whose stem breaks that rule stays
  listed, but its details answer 404 until it is renamed
- **Pages on other sites stop sending writes, with the proxy's token, to a
  deployment on the local network (LAN).** Browsers send no Sec-Fetch-Site
  header to a plain-HTTP address that is not loopback, so such a request
  went straight to the token check, and nginx adds the token to everything
  it proxies: a form on any website could pause the queue or empty every
  index. Lacking that header, a request now passes only with no Origin at
  all (curl, a link, an image) or with a trusted origin, the address the
  browser used, or a host from `ALLOWED_HOSTS`. Behind any plain-HTTP
  proxy, list the host name the browser uses in `ALLOWED_HOSTS` unless it
  is loopback, or the UI's writes answer 403: the server believes an
  `X-Forwarded-Host` only for such a name. Keep `EXTENSION_ORIGINS` up to
  date: over plain HTTP, an outdated extension id now locks the extension
  out
- **The web UI refuses to load inside another site's frame.** The `client`
  container answers every page with `Content-Security-Policy:
  frame-ancestors 'none'` and `X-Frame-Options: DENY`. Inside a frame the
  UI's requests carry its own origin, so nothing on the server could tell
  a click a hostile page arranged from one the user meant. An iframe embed,
  such as a Home Assistant panel, stops working; API answers keep the
  security headers that the helmet middleware already sets
- **Repair requests share the queue's size limit.** The repair endpoint
  walked every entry in its body, so a body with tens of thousands of tiny
  invalid entries made the server check and skip each one, while it stayed
  well inside the size limit. Past 40,330 entries it now answers 400 before
  it opens `.videos-index.json`
- **yt-dlp lists a channel from the URL the app checked.** Fetching a
  channel's list validated the configured `channelUrl` with Node's URL
  parser, then passed yt-dlp the raw text. Python's urlsplit reads
  `https://www.youtube.com\@127.0.0.1:9200` as host 127.0.0.1, port 9200,
  where Node sees www.youtube.com. yt-dlp now gets the URL rebuilt from its
  host and path. A backslash or a user name part (`user@`) in the URL is
  refused when the config is saved and when it is read, and the `/videos`
  the app appends no longer ends up inside the `?si=…` query of a shared
  link
- **Stems containing `$` stay out of yt-dlp's output template.** yt-dlp
  expands environment variables in `-o` before it fills in
  the fields, so updating or repairing a video stored as
  `$API_TOKEN.mp4` would have written the token into a file name. App
  downloads never hold a `$` (`--restrict-filenames` drops it). A
  hand-named file holding one stays listed, searchable and playable;
  updating or repairing it is skipped ("file name contains $") rather than
  queued as a job that cannot run
- **The extension asks for storage only.** It also asked for `activeTab`
  and `scripting`, which none of its code calls: the manifest declares the
  content script, and the popup needs just the active tab's id. Chrome
  drops both, without a prompt, once the rebuilt extension is reloaded

### Fixed

- **The page stays put behind an open dialog.** With the folder settings or
  the Rebuild indices confirmation open, the mouse wheel or a swipe over the
  dimmed area scrolled the page underneath, so closing the dialog left you
  somewhere else. The page now holds still until the dialog closes
- **The Chrome extension can be set up with the Docker stack.** The stack
  requires an API token and publishes the server on `127.0.0.1` only, but
  the extension's options refused to save a token next to any `http://`
  Server URL, so every download from the extension answered 401. A
  loopback address (`localhost`, `127.0.0.1`, `[::1]`) now takes the token
  over plain http, since such a request never leaves the machine. Any
  other `http://` address still refuses it
- **Videos YouTube dubs automatically get their subtitles again.** A
  dubbed upload carries one caption track per audio language, and yt-dlp,
  asked for `en`, could pick English translated from a dubbed track.
  YouTube refuses those with HTTP 429 (Too Many Requests), yt-dlp merely
  warns, and downloads reported success with no subtitle file at all.
  Downloads, updates and repairs now also fetch what the original audio
  says (`en-orig` beside `en`) and keep it under the familiar
  `<name>.en.vtt`, where the player, search and summaries have always
  looked. Tracks people wrote stay untouched, like any subtitle a repair
  finds already present. If neither track comes through, a line in that
  job's log says which language is missing
- **A summary provider the server cannot reach no longer passes for an
  Elasticsearch outage.** Its socket error went down the path meant for a
  dead cluster: a 503 that named Elasticsearch, the outage banner,
  and a few seconds in which every index read was refused. The summary
  request now answers a plain 500 instead
- **A stored summary outlasts a subtitle that only moved in time.** File
  times alone decided whether a summary was current, so an update that
  re-timed the cues, or a subtitle copied without its file times, made the
  summary of unchanged words look stale. With a key that meant paying for
  it again, and without one a 503. A new summary keeps the sha256 of its
  subtitle text in `<name>.summary.sha256`, the digest file, and stays
  current while the subtitle holds that text, whatever its file time; new
  words make it stale even under an older time.
  Summaries saved before this version keep the time rule until they are
  made again
- **A channel list past 64 MiB of yt-dlp output fails instead of saving a
  cut list.** The fetch kept what fit under its cap and reported success,
  so list.json of a very large channel lost its older videos. yt-dlp is now
  stopped at the cap, the fetch answers 500 and the old list stays
- **The security docs describe the checks the code makes.** `extraArgs`
  takes only the names in `ALLOWED_EXTRA_ARGS`, `ALLOWED_HOSTS` judges
  incoming requests (their `Host`, and over plain HTTP their `Origin`) and
  nothing outbound, and the `CORS_ORIGINS` example is a same-site origin,
  because a request whose Sec-Fetch-Site header says cross-site is refused
  even when its origin is listed
- **The compose stack hands `CORS_ORIGINS` and `EXTENSION_ORIGINS` to the
  server.** The server's 403 messages name both settings, yet putting them
  in `.env` changed nothing, because the compose file did not pass them on,
  so a compose deploy could not pin the extension's id
- **A failed channel listing keeps only the end of yt-dlp's stderr.** Its
  error carried every byte yt-dlp had written there and was logged whole,
  and the startup version check kept all of its stderr in memory as
  well. The last 64 KiB stay, starting at the first full line in
  them when there is one, which keeps the closing ERROR line
- **Sidecar repairs write under the file's own name.** Sidecars are the
  files that sit beside a video (subtitles, thumbnail, description,
  `info.json`), and these repairs fetch the missing ones. An `-o` value
  that starts with an output type and a colon is, to yt-dlp, a template
  for that one type, so a file someone called `Description:My talk.mp4`
  got its sidecars under other names, where the app never looks
- **One channel listing runs at a time per folder.** A second browser tab,
  a reload mid-fetch or a script each started their own yt-dlp on that
  channel, bypassing the queue's limits. A later request now gets the
  answer of the listing already under way; once that listing has finished,
  the next click starts a new one
- **Titles with a percentage leave the progress bar alone.** The parser
  took the first number before a `%` on any line, so a title such as
  `50%_off`, or an error that quoted `42%`, set the bar, and a title with
  "completed" in it set it to 100. Only the `--progress-template` line and
  yt-dlp's default bar count now. Both patterns match only from the start
  of a line, which also ends the slow regular-expression backtracking that
  a long run of digits caused
- **`impersonate: true` works in the Docker image.** The image installed a
  bare yt-dlp without curl_cffi, the library yt-dlp needs to pass for a
  browser, so every job of a folder set to impersonate failed at once. It
  now installs `yt-dlp[pin,pin-curl-cffi,pin-deno]` from prebuilt wheels
  only, which also brings yt-dlp-ejs and deno for YouTube's JavaScript
  challenges. yt-dlp runs deno with no permissions, so YouTube's player code
  sees neither the environment nor the network
- **The boot log reports the yt-dlp the queue runs.** It asked the `yt-dlp`
  on `PATH` even when `YTDLP_PATH` named another binary, so a typo there
  printed a healthy version while every job failed. The version now comes
  from the binary `YTDLP_PATH` names, resolved once, so a relative value
  means one binary for the boot check and every job; a missing one gets a
  boot warning that names the command and says to check `YTDLP_PATH`
- **A cluster that refuses writes no longer reads as healthy.** A nearly full
  disk turns Elasticsearch read-only: search keeps working while new
  downloads never reach it, and `/health` only pinged. The probe now reads
  the cluster's write blocks, answers `writes: "refused"`, and the app shows
  a read-only banner until writes come back. The banner asks for a full
  Refresh index afterwards, since the indexing write that follows a download
  gives up after about 10.5 minutes of retries
- **A bot wall counts as a permanent failure.** YouTube writes "Sign
  in to confirm you’re not a bot" with a typographic apostrophe, which the
  pattern did not take, so each such job ran its whole retry backoff. Both
  apostrophes match now, in the patterns for the bot check and for
  unavailable videos
- **The Elasticsearch banners reach a screen reader.** Their live region,
  the area screen readers watch for changes, was mounted
  together with its text, which screen readers do not announce; the region
  now stays mounted and the banner appears inside it
- **Indexing after a download notices an unreachable cluster.** The
  `elasticsearch_up` metric stayed at 1, and the next health probe kept
  trusting the old Elasticsearch client; each such failure now marks
  Elasticsearch down and logs one line
- **A reindex batch the cluster refused whole keeps the folder's index.** Two
  copies of one video share an id, and the check for a fully refused batch
  counted ids, so such a batch read as partly written and an empty version
  replaced the folder's index
- **Summary costs count for dated model names.** Responses name a snapshot
  such as `gpt-4o-2024-08-06`, which no price list held, so the cost metric
  read 0 and each snapshot opened a metric series of its own. The request, token and
  cost series carry the configured model now, and an answer without a summary
  counts as an error with its billed tokens
- **Container logs stop growing without bound.** Each compose service keeps
  at most five 10 MB files, and so does the documented Elasticsearch
  `docker run`, which names the json-file driver those caps belong to. nginx
  no longer logs `/api` requests, query strings included.
  A container keeps its old log settings until it is created again
- **Videos with hundreds of thousands of comments no longer fail their
  folder's reindex.** Every comment went into the document's search text, so
  one such video pushed a bulk request past the 100 MB Elasticsearch
  accepts, and the cluster answered 413 (request too large). A document now
  keeps whole comments up to 10 million characters and stops before the
  first one that would cross that
  mark. The video page still lists every comment; the ones past the mark just
  stop matching a search
- **Opening comment-heavy videos one after another no longer fills the
  server's memory.** The comment cache kept the last 50 parsed trees however
  large they were. The cache now counts each tree by the size of the file it
  came from and keeps the trees within a quarter of the heap; only the tree
  parsed last may push the total past that, and when room is needed the
  tree read longest ago goes first. Two views of one video that arrive
  together share a single parse
- **A video page reads its `info.json` once.** The details route parsed the
  whole file for the title and counts, then the comment cache parsed it
  again. Those fields come from the index now, so a count written by hand as
  text no longer breaks the page, and an edit made outside the app shows
  after the folder's next reindex
- **A video whose `info.json` passes 512 MiB stays searchable.** Node cannot
  hold a string that long, so the reindex skipped such a video as unreadable
  and its comments answered 500. Its id and title now come from the start of
  the file, and its page opens with no comments
- **A download finished during a rebuild of the folder index stays in
  `.videos-index.json`.** A rebuild that listed the folder before the job's
  files arrived saved its result last and so dropped the new video, and
  reading a collection folder during a job's index refresh could lose an
  entry the same way. Writes to one folder's index now take turns
- **A full reindex of a big folder stops spending seconds on file names.**
  Each video searched the whole folder listing for its sidecars, about 4 s
  for 1,500 videos with six sidecars apiece; grouping the listing by stem once
  brings that to some 40 ms. Rebuilding `.videos-index.json` no longer
  parses each `info.json` whole either: a scan stops once it has seen the
  comment and description keys
- **Thumbnails and playback stop spending the request budget.** Each card's
  thumbnail and every range the player fetched counted toward the 2,000
  requests per 10 minutes one IP address may make, so a long session ran it out:
  thumbnails answered 429 and vanished, and the tab's own API calls were
  refused next. A file read that names its folder and passes the origin and
  token checks, as the web UI's reads do, is no longer counted. A refused
  one, such as a guess at the API token, still counts, and so does a read
  without the folder, which asks Elasticsearch where the file lives
- **`.jpg`, `.jpeg` and `.png` thumbnails load as images and stay cached.**
  The file route only knew `.webp`, so the rest went out as
  `application/octet-stream`, uncached, and came down again on every visit.
  They now get the year-long immutable cache `.webp` has
- **Downloads no longer keep the library watcher busy.** It watched whole
  drives recursively, so every write a download made woke it, and on Linux
  Node set up one watch per file and listed a folder again on each event. Only
  the directories that decide the folder list are watched now, such as
  `/Volumes` and the top of each drive. A folder that turns into a channel
  some time after it was created waits for the check that runs every minute
- **A video no longer takes a sibling's subtitles.** An older
  `<date>_<title>` name keeps a title's dot, so the file name of every
  caption of "Part 1.5" started with the name of "Part 1", and the app took
  those captions for the transcript of that video, offered them as its
  player tracks and counted their languages in the channel console. A subtitle belongs to
  a video only as `<name>.vtt` or `<name>.<language>.vtt` now, and the
  captions of a sibling video never count. The console's language badges
  catch up after `POST /api/folder/rebuild-index`
- **Videos without a thumbnail show up in search.** The reindex dropped any
  video lacking a `.webp` or `.jpg` beside it, so a folder downloaded with
  `--no-write-thumbnail` stayed invisible, while the channel console counted
  `.png` and `.jpeg` too and reported no gap. Media plus `info.json` is
  enough now: the card draws a placeholder, the player goes without a
  poster, and search and console share one thumbnail rule. A folder whose
  every video failed to read, as on a dying drive, keeps its previous index
  instead of publishing an empty one
- **Auto-captions are read once per line.** YouTube's rolling captions show
  each line two or three times, and every copy went into the text, so the
  100,000-character transcript cap kept only the first third or so of a long
  video's speech, and summaries paid for each sentence thrice. A line
  equal to the one before it is dropped now; one said again later stays.
  Cached summaries are kept, and stored transcripts shrink when reindexed
- **"World's" turns up for `world`.** The tokenizer kept a possessive as
  one word, two edits away from the word itself, while fuzzy matching lets
  a five-letter query differ by one edit, so titles like "Tesla's Cheapest Car"
  never matched their brand. The analyzer drops a trailing `'s` now, written
  with `'`, `’`, `‘` or `＇`, from stored and typed text alike, in folders
  reindexed after the upgrade
- **Videos with billions of views get indexed.** View counts were mapped as
  32-bit integers, so the cluster turned away anything past 2,147,483,647,
  and a folder of nothing but such hits lost its whole reindex. They are
  stored as `long` now, and sorting by views spans old and new folders; a
  folder indexed earlier keeps refusing them until it is rebuilt in full
- **An abandoned search stops on the cluster too.** Typing a new phrase
  aborted the browser's request, but the server kept waiting on
  Elasticsearch, which went on scoring and highlighting a page nobody would
  read. The server now drops its own request once the client disconnects,
  and Elasticsearch cancels the search along with it
- **One huge comment section no longer empties its folder from a search.**
  Past a million characters, the Elasticsearch highlighter, which cuts the
  match snippets, failed the shard holding that video. The other videos of
  its folder vanished from the page while the total still counted them,
  and searching that folder's category alone answered 500.
  Snippets now come from the first 100,000 characters of a field. A folder
  that cannot answer for another reason is left off the page as before, and
  the server log now names it
- **Libraries past 155 folders can search again.** Each read put every
  folder's alias into its URL, and from folder 156 on that request line
  outgrew the 4 KB Elasticsearch accepts, so searching, opening a video and
  listing channels all failed with a 500. The alias list now travels inside
  the body of a multi-search request (`_msearch`), whatever the folder count
- **A rate-limited summary waits as long as the provider asks.** The OpenAI
  client library gives a 429 error the response's `Headers` object. The
  retry code read it as a plain object and never found `Retry-After` in it,
  so every throttled request sat out a flat 5 s before trying the next
  model. The wait now follows the header, kept between 1 and 30 s
- **Downloads finished mid-reindex stay searchable.** Their job wrote each
  video through the alias into the old index, the one the reindex was
  about to replace and delete, so the video disappeared from search until
  another full reindex. On a folder getting its first index, that write
  even deleted the index still being built, and that folder's reindex
  failed. Such writes now wait until the fresh index is live, and the job
  itself ends right away
- **A backlog of thousands of jobs no longer stalls the server.** Every start,
  finish or cancel rescanned the whole queue once per waiting job, which
  blocked the event loop for about a second at 6,000 jobs. Scheduling now
  walks the queue once per change
- **Cancelled jobs stay cancelled across a restart.** A cancel that arrived
  during an earlier save of `.queue-state.json` was compared with the file
  from before that save, judged unchanged and dropped, so the next boot
  brought the job back
- **Successful downloads stop showing `incomplete`.** The step that flags a
  finished job as incomplete, when no media file turned up, read the folder
  index from before the job, and that index never lists a video still being
  fetched
- **Notices and file names cannot fail a run anymore.** Permanent failures
  come only from `ERROR:` lines, and a reason about the video counts only
  when yt-dlp's extractor itself raised it. yt-dlp's "age-restricted; some formats may
  be missing" notice used to mark a finished download unavailable for 30
  days, and `ENOSPC` inside a title failed one as a full disk
- yt-dlp 2026.8.19 words geo blocks as "The uploader has not made this video
  available in your country"; that wording is recognised now instead of
  costing three attempts
- Interrupted downloads keep their `.part` files through a shutdown, so the
  restored job resumes them; cancelling one that waits for a retry removes
  them
- When the indexing that follows a job is retried, the retries in one
  folder merge their batches, so a later failure cannot discard an earlier
  batch
- Each failed job writes one warning with its reason and yt-dlp's last error
  line to the server log
- On an uncaught crash the server kills its yt-dlp process groups with
  SIGKILL, so no ffmpeg merge survives to corrupt the file the restored job
  merges
- **A sidecar repair no longer destroys what it was sent to complete.**
  "Repair gaps" and "Repair this video" asked yt-dlp for the missing files
  with its default overwrite policy. That rewrote the info.json without a
  comment section, so the archived comments of every repaired video were
  gone from disk and from search, including comments YouTube no longer
  serves. It also deleted a subtitle or a thumbnail before fetching it again,
  so a 429 left the file missing while the job reported success. Sidecar
  repairs now run with `--no-overwrites`: every file already there stays as
  it is, and only the missing ones are written
- **Refreshing a video's metadata no longer overwrites the archived files with what
  YouTube serves today.** "Update", "Update stale" and "Refresh comments" ran
  yt-dlp over the archived files. Comments turned off since the download, a
  refused or cut-off comment page, or a blanked description all landed as
  they were, and a throttled subtitle was deleted before it failed to come
  back. A run that failed had rewritten the files anyway, once per attempt.
  These jobs now write into a hidden `.videodeck-staging/<jobId>/` directory,
  and the server merges the result into the archived files. The comment section is
  the union of the archived and the fresh one (fresh copies win, archived
  publish dates stay), a field or a file the run did not bring stays, a blank
  description never replaces a real one, an archived thumbnail stays, and a
  file that came back unchanged is not touched, so its cached summary stays
  valid. Machine captions never overwrite an archived subtitle a person
  wrote. A run that fails leaves the archived files exactly as they were. A comment
  refresh YouTube cut short is merged rather than retried from page one. Two
  videos that share one file name stop the refresh instead of being merged
  into one, and an archived `info.json` that does not parse is copied aside
  (`<stem>.info.json.unparseable-<time>`) before the fresh one replaces it
- **A rebuild of the folder index no longer rewrites `archive.txt`.** The
  folder index (`.videos-index.json`, not the Elasticsearch index) is rebuilt
  on its own whenever it is missing or outdated, and that rebuild replaced the
  lines of `archive.txt` with the videos it could index. Lines for a
  `.webm`, for a download without its `info.json` or for another site's
  video were dropped, and the next channel download fetched the YouTube ones
  among them again in
  full. A rebuild now only adds lines; removing them stays with
  `POST /api/folder/archive/reconcile`
- **Fetching a channel's playlist no longer truncates `list.json`.** When
  YouTube answered a later page of the listing with incomplete data,
  yt-dlp stopped paging, exited 0, and the oldest part of the channel
  disappeared from the
  list. The fetch now fails instead (`raise_incomplete_data`), and the list on
  disk stays as it was

### Changed

- **Plainer wording in the UI and the logs.** The read-only banner says
  that Elasticsearch is read-only, and the server's messages say in full
  what they mean: the 403 for a page on a loopback address, the error of a
  yt-dlp run whose output passes 64 MiB, the job log note about a staged
  file the merge leaves out, and the boot warning about indices built under
  an older analysis version. The docs and code comments this release added
  now spell out their acronyms and terms, and `docs/DEVELOPMENT.md` ends
  with a glossary
- **A summary is made only when you ask for one.** A video page sent its
  subtitles to the provider whenever no summary was stored, so the first
  view of every video was billed, a server without a key showed an error on
  each view, and on a plain-HTTP LAN address a link or an image on any other
  site could start that paid call. Viewing now only reads:
  `GET /api/videos/:id/summary` answers `ready` with the stored text, or
  `none` and whether a `POST` could make one (`canGenerate`). The Generate
  summary button sends that `POST`, which writes the summary to disk for
  every later view, and its progress and errors show in the section instead
  of toasts. A script that created summaries through the GET has to POST
  instead
- **Rebuild indices asks before it runs.** It swaps each folder's index
  for a blank one, so search finds nothing until Refresh index runs again,
  and a single click on the menu entry used to start it. A dialog now names
  that cost, with Cancel focused; Escape or Cancel leaves the indices alone
- **Rebuild every index once after upgrading:** `POST /api/videos/refreshCache`
  without `onlyMissing` (Refresh index, with "missing only (use existing index)"
  unchecked). An `onlyMissing` run, or a drive plugged back in, keeps indices
  built earlier, which lack these fixes from above: the billion-view counts,
  possessive matching, once-per-line auto-captions, thumbnail-less videos,
  the capped comment text, oversized `info.json` files, and no captions
  borrowed from a sibling. New indices carry an analysis version in their
  mapping, and the boot log names each folder whose index still has an older
  one
- **`GET /api/videos/:id/details` no longer returns `duration`.** Nothing
  rendered it, and the index does not store it, so keeping it would have
  meant parsing the `info.json` on every view again
- **The server image carries only the server's production dependencies**:
  87 packages instead of 170, without the client's packages or the test
  tooling. deno adds about 125 MB back
- **The server image runs yt-dlp 2026.11.23** instead of 2026.8.19: the
  dependency versions the older release pinned held a brotli with an
  out-of-bounds write (CVE-2026-111497), a certifi with compromised
  intermediate certificates and an older urllib3, and the versions the new
  release pins carry no published advisory
- **A missing library folder at boot says why.** The error that stops the
  server tells a typo apart from a drive that looks unmounted, including an
  empty mount point and a library folder that is a broken symbolic link.
  It also suggests a glob pattern that would let the server start without
  the drive; for a link, a pattern that starts where the link leads
- **The reindex summary tells refused documents from unreadable files.**
  `rejected` counts documents Elasticsearch refused, `skipped` only videos
  that could not be read, and `folderErrors` counts every failed folder,
  those past the 20 messages `errors` keeps included
- **A typed phrase ranks by relevance unless you pick a sort.** Results
  stayed newest first, so a recent video sharing one common word with the
  phrase in a single comment outranked the video the phrase named in its
  title. With a phrase and no sort chosen, results now follow the score,
  computed over the statistics of every folder at once, and the word as you
  typed it weighs more than a near spelling; clearing the phrase brings back
  newest first, and a sort you picked survives both. Old `?q=` bookmarks
  open by relevance
- **Search ignores file names.** A stem yt-dlp writes is one token to the
  analyzer and never matched, while a file named by hand split into words
  that weighed more than its title. Titles hold those same words, and a
  video without one takes its file name as its title when indexed.
  Older indices keep the unused subfield until their next reindex
- **Test runs never read `server/.env`.** Only the server's entry point
  loads it, ahead of every import, where `config.ts` used to load it for
  anything that imported the app. A remote cluster for the server's
  `test:integration` now has to be exported as `ELASTICSEARCH_URL`. The
  in-process backend that `test-infra` boots for the integration tests of
  both the client and the server now stops with an error when a server
  module was loaded before it and had already read the developer's own
  values
- **A new download's file name ends in its id**:
  `<upload_date>_<title>_<id>` replaces `<upload_date>_<title>`. Under
  `--restrict-filenames`, titles differing only in Polish letters or
  punctuation, or in case on a case-insensitive drive, came out as one name,
  so a second video of that day rewrote the first one's `info.json`,
  description, subtitles and thumbnail while keeping its media. Files already
  on disk stay as they are and keep working. Before upgrading, let the queue
  drain, or cancel every download that has started, including any in its
  retry delay: after the restart such a download starts over under the new name,
  and its sidecars and partial media (`.part`, `.ytdl`) stay under the old one
  until deleted by hand
- **The extension stops fetching a video the folder already holds**: its
  route checks the folder index, as the queue route does, and answers
  "Already downloaded" without a job. Now that new names end in the id, a
  video whose `archive.txt` line went missing would otherwise be downloaded
  again under a second name

### Added

- **Both images report their health** through a `/health/live` healthcheck,
  so `docker compose ps` shows it and `docker compose up --wait` waits for
  it. A healthy answer to the server's probe counts in the metrics but
  leaves no line in the request log
- **Paste a YouTube link or id into search to check whether it is
  archived.** A watch, share or Shorts link is looked up by id within the
  current filters: the video comes back, or an empty list if the library
  lacks it. A bare 11-character id finds its video the same way, and one the
  library lacks is searched as text, like any other word
- **Videos YouTube will not hand over stop filling the queue with errors**: a
  `download` for a video the catalog reports as `subscriber_only` or
  `premium_only` is skipped before a job exists, and a failure that waiting
  cannot fix (`members-only`, `private`, `removed`, `geo-restricted`,
  `age-gate`) is remembered in the folder's `.unavailable.json` for 30 days.
  The channel console counts those videos as `unavailable`, apart from
  `notDownloaded`, and the row badge names the reason instead of calling a
  members-only video "not downloaded". On the Charles Dowding channel this
  turns 66 failing jobs into one line of text. `POST /api/folder/queue` takes
  `force: true` to queue one anyway
- **Per-video state instead of a yes/no flag**: `GET /api/folder/state` and
  `GET /api/folder/video-state` report what a download left on disk
  (thumbnail, description, subtitle languages, comments) and name what each
  video still misses. A video that never got its Polish subtitles stops
  looking complete. Videos the channel no longer lists show up as orphans
- **Sidecar repair**: `POST /api/folder/repair` queues `repair` jobs. They run
  `yt-dlp --skip-download` with the folder's sidecar flags and no
  `--download-archive`, so a missing subtitle is fetched without touching the
  video file or pulling the comment section again
- **Archive reconciliation**: `POST /api/folder/archive/reconcile` reports how
  far `archive.txt` has drifted from the disk and repairs it (`add`, `remove`,
  `rebuild`). It refuses to follow the disk while a folder holds no
  `.info.json`. That is how an unmounted drive looks, and emptying the archive
  then re-downloads a whole channel
- **`incomplete` jobs tell the truth**: a download whose media never appeared
  ends as `done` with `incomplete: true` and a log line naming what is missing.
  `yt-dlp -i` otherwise reports success for a run that wrote only sidecars
- **pnpm workspaces** (like vita-tracker): one `pnpm-lock.yaml`, corepack-pinned
  pnpm, a `@videodeck/shared` workspace package and a new **`test-infra`**
  package shared by the server and client test suites
- **Client integration suite** in the vita-tracker style: the real `<App />`
  renders against the REAL backend booted in-process (fake Elasticsearch,
  mock OpenAI server, fake yt-dlp writing real files, seeded temp folders)
  with no spawned processes and no Playwright at this layer; Playwright stays
  the thin mocked-API browser suite
- Download queue persists active jobs across server restarts (jobs resume as
  queued after reboot; paused state is kept) and graceful shutdown now waits
  for yt-dlp children to stop and closes open SSE streams before exiting
- Index rebuild ("Odbuduj indeksy") now tracks the background job to
  completion with a progress toast instead of reporting done immediately;
  a rebuild that is already running is joined, and failures surface the
  server-side error
- **Design contract and landing page**: `DESIGN.md` codifies the visual
  language (tokens, typography, spacing, components, a11y), a repo-scoped
  `ui-design` skill turns it into a checklist for UI changes, and a static
  landing page built from the same tokens lives at `docs/landing/index.html`
- **Engineering skill pack, part one**: repo-scoped skills for test-driven
  development, code review, debugging and security hardening, shared testing
  and security checklists in `.agents/references/`, and a repo-invariant
  script that validates skill frontmatter and the no-em-dash rule
- **Engineering skill pack, part two**: skills for spec-driven development,
  task breakdown, incremental slices, requirement interviews, and the
  git/CI/shipping/deprecation workflow adapted to the branch, PR and
  squash-merge flow and our CI checks
- **Engineering skill pack, part three**: the ui-design skill gains
  component-architecture and WCAG 2.1 AA guidance with an accessibility
  checklist, a using-agent-skills routing skill, and four review personas in
  `.agents/personas/`
- **Architecture map with archify**: the vendored archify CLI (MIT) renders
  the runtime architecture from typed JSON in `docs/architecture/`, and
  `pnpm run test:scripts` validates every diagram and goldens the committed
  HTML so the map cannot drift from its source
- **Archify diagrams, part two**: queue lifecycle, SSE download stream and
  CI/release workflow maps join `docs/architecture/`, and the review persona
  plus the PR template now ask for an architecture delta receipt when
  package boundaries change
- **Context linter**: `scripts/check-context.test.mjs` (part of
  `pnpm run test:scripts`) pins every command and path AGENTS.md references
  to the real repo, keeps the Skills list aligned with the skill
  directories, and fails on stale npm or npx commands in our docs
- **AGENTS.md craft pass**: the four working principles (understand,
  minimize, prove, verify) join the Definition of done, and the Skills
  section states the progressive-disclosure rule
- **UI audit scorecard**: the ui-design skill's audit mode now scores five
  dimensions (tokens, hierarchy, primitives, a11y, copy) with Nielsen
  heuristics, design laws and a persona walkthrough, every finding tagged
  by business impact
- **`pnpm run verify`**: one command chains the whole local gate (format,
  lint, type-aware ESLint, script linting and tests, knip, dependency
  cruiser, the humanizer gate, typecheck, unit, integration and Playwright
  suites), and CI installs through a shared composite action so the jobs
  cannot drift apart
- The checkbox and tooltip primitives come from Radix instead of hand-rolled
  markup, which brings the focus, keyboard and ARIA behaviour of both
  controls with them
- **Channel console on the download page**: `/download` now lists one row per
  channel with its playlist state, video counts and queue activity, filters
  and sorts that list, and expands a row into the folder section it replaced.
  Each row carries the queue actions that matter (download all, update stale,
  update all, cancel the channel's jobs, fetch the playlist) in one row menu,
  so a library of sixty channels stays near one screen instead of twenty
  stacked lists. The video column stacks its numbers as
  plain lines, the expanded row continues the table instead of opening a card
  of its own (no second header, no nested border), and the config form opens
  from the row menu. The counts come from a new
  `GET /api/folder/summaries` endpoint with its own cache, the table is
  reachable by URL (`q`, `filter`, `sort`, `folder`), and its header row
  sticks under the queue bar so the columns keep their names while the
  library scrolls past
- **Collection folders** for single downloads (the browser extension, yt-dlp
  in a terminal): `"kind": "collection"` in `config.json`, or the new box in
  the config form, turns a folder into a collection. Its console row says
  "kolekcja" instead of "brak channelUrl" and "brak list.json", its menu
  keeps the updates and drops the playlist and "Pobierz wszystkie", and
  opening the row lists the downloaded videos right away. That list comes
  from the folder index, which now records video titles and adds videos
  downloaded outside the queue each time the collection is read

- `sse_streams_open` on `/metrics`: how many download streams the server is holding open right now
- **The client is linted with the whole React Compiler rule set**: `eslint.config.mjs`
  spreads the flat `recommended-latest` preset of `eslint-plugin-react-hooks`
  instead of registering two rules by hand, which turns on seventeen rules
  (purity, immutability, refs, set-state-in-effect,
  preserve-manual-memoization and the rest). The nine "ref written during
  render" findings it surfaced are fixed: the download queue keeps its newest
  callbacks and resets its per-folder bookkeeping in effects, and the list
  scroll hook reads a stored position in an effect declared before the one
  that restores it. A new test in `useDownloadQueue.test.ts` pins the folder
  switch so a drained queue is never reported for the folder that follows
  (verified to fail without the reset). `set-state-in-effect` over-reports:
  it flags an effect that calls an async loader even when the state update
  lands after the await, so the three fetch-on-mount hooks carry a per-line
  disable that names the reason
- **React Compiler 1.0 memoizes the client**: `babel-plugin-react-compiler`
  and `@rolldown/plugin-babel` (both optional peers of `@vitejs/plugin-react`
  6, whose inline `babel` option is gone) run the compiler preset in
  `client/vite.config.ts`. Measured on this source, a production build grows by
  about 15 KB gzipped and takes about 1.2 s longer, so the price is small and
  the re-render win is the part this environment cannot measure: React DevTools
  shows the "Memo" badge on compiled components instead. Existing manual
  memoization stays, because removing it changes compiler output
### Added
- **The prose gate covers the whole repository**: `humanizer:gate` also scans
  the four plans under `docs/plans/` and the landing page, and a new
  repo-invariant test (`scripts/check-prose-gate-coverage.test.mjs`) fails
  when a Markdown file, or an HTML document under `docs/`, is covered by
  neither the gate nor a reasoned exemption. Exemptions carry their reason,
  and a stale one fails the test as well. Every scanned file now carries a
  baseline score too, because the gate skips a file it has no entry for: before
  this, four documents were scanned on every run and never compared. The client
  and extension HTML is
  application markup rather than prose, which the rule states instead of
  exempting it silently
- **The stylesheets are linted, with a browser contract behind them**:
  `@eslint/css` joins the flat config for the client stylesheets, which
  `pnpm run lint:types` already reaches, and AGENTS.md states the target that
  the new rule enforces: a feature has to be Baseline available as of 2025 to
  ship without a guard. The first run found one real defect, a deprecated
  `word-break: break-word` that is now `overflow-wrap: anywhere`, and six
  deliberate uses of the standard `line-clamp` and the unprefixed
  `user-select`, neither of which is Baseline yet, so each carries an inline
  exception that names its reason
- **The landing page reads in both themes and shares the client palette**: it
  declares `color-scheme: light dark`, carries a dark block built from the same
  tokens, and its footer link moved to `--color-primary-text`, because the
  accent as text measured 3.44:1 on the dark background. A guard
  (`scripts/check-landing-tokens.test.mjs`) compares the page with
  `client/src/index.css` token by token in both schemes, keeps every literal
  either token-backed or on a named-exception list, checks text contrast at
  4.5:1, and fails on an em dash. The page is in the prose baseline now, so its
  score is a ratchet instead of a report
- **No more flash of the wrong theme, and one token block instead of two**:
  `client/src/index.css` declares `color-scheme: light dark` once and writes
  the seventeen tokens that differ between themes as
  `light-dark(<light>, <dark>)`, so the dark palette is no longer a second
  copy that can drift. A short inline script in `client/index.html` reads the
  stored choice before the first paint, which is what removes the light frame
  a dark-mode user used to see, and two `theme-color` metas tint the browser
  chrome in both schemes. `useTheme` keeps owning the choice after mount, and
  the storage key it persists to is exported so a test can pin it against the
  inline script instead of trusting two copies of a string
- **Every route names its document, the results page has a heading, and the
  shell offers a skip link**: each route renders a `<title>`, which React 19
  hoists into the head with no effect and no library, so the tab, the history
  entry and a screen reader all say where the reader is, and the results title
  carries the search phrase. The list page gains the `<h1>` it never had,
  visually hidden because the search bar is the visual anchor on that route.
  The shell starts with a skip link that targets the landmark every route
  marks with one shared id, so the pair cannot drift apart
- **Elevation is a token, and the console's numbers line up**: the thirteen
  `box-shadow` values that spelled out their own colour now come from
  `--shadow-card` and `--shadow-popover`, or mix an accent token through
  `color-mix()`, and their light halves resolve to exactly the colours they
  replaced. Both elevation tokens deepen in dark mode, where a ten percent
  black shadow is invisible on the dark surface. The channel console's counts
  use tabular figures, so a column of numbers stops shifting as counts change,
  the console heading balances its two lines, the film title uses
  `text-wrap: pretty` behind an `@supports` guard because that value is not
  Baseline 2025 yet, and the same title scales with `clamp()` between the 360px
  and 1400px bounds instead of a fixed 1.8rem
- **The player hands itself to the operating system and remembers the place**:
  the detail page sets Media Session metadata (title, channel, poster) and
  routes the play, pause and seek actions back to the element, so the lock
  screen and the media keys drive it, and it clears both on the way out. The
  video is `playsInline` and preloads its header alone, so iOS stops taking it
  full screen on its own and the server does not stream a film nobody started.
  The position is kept per video and offered above the player as "Wznów od
  12:34" or "Od początku", never as an autoplay: a position under ten seconds,
  or within fifteen seconds of the end, is not offered at all
### Added

- The client says when Elasticsearch is unreachable instead of turning it into
  a generic error per page: a banner under the top bar names what is off
  (search and indexing) and what still works (downloads, the video list, the
  queue), the search page reports the cluster rather than "no results", the
  index actions in the gear menu are disabled while it is down, and the retry
  clears the banner as soon as it answers again. A failed request reports the
  outage itself, so the banner does not wait for the next poll.

### Added

- **DeepSeek summaries**: the summary endpoint runs on OpenAI or DeepSeek and
  picks by environment. `DEEPSEEK_API_KEY` alone switches to DeepSeek, because
  that is the one-line switch; `SUMMARY_PROVIDER=openai|deepseek` pins the
  choice when both keys are present, and a pinned provider whose key is missing
  answers 503 instead of spending the other account. `DEEPSEEK_BASE_URL` points
  a gateway or a test somewhere else, and `DEEPSEEK_MODEL` takes a model name or
  `name:effort` (for example `deepseek-v4-pro:high`), where the effort turns
  DeepSeek's thinking mode on at `none`, `minimal`, `low`, `medium`, `high`,
  `xhigh` or `max`. A bare name keeps thinking off, which is cheaper and enough
  for a summary, and a colon that is not an effort word stays inside the model
  name so gateway tags like `qwen3:32b` still work. The disk cache,
  the in-flight dedup, the two-generation semaphore, the 429 fallback and the
  truncation marker are untouched: only the provider profile moved. DeepSeek
  without an effort gets a 100k input budget against OpenAI's 25k, so long
  transcripts stop being cut, and with thinking on the output cap grows because
  reasoning shares it

### Changed

- The summary metrics are named `summary_requests_total`,
  `summary_tokens_total` and `summary_estimated_cost_cents_total` now, each
  carrying a `provider` label. The old `openai_summary_*` names are gone, so a
  Grafana query matching them has to be updated
- The 503 body that explains a missing key names both variables
  instead of `OPENAI_API_KEY` alone

### Fixed

- The cost line the summary service logs names its unit. It printed a cents
  value behind a dollar sign, so every logged summary read as a hundred times
  its real cost

### Changed

- The status page polls counters now, not the whole queue. On a real instance
  the old poll shipped 5.6 MB every 1.5 seconds once 6,808 jobs sat in the
  queue, because every job carried its log. The list is log-free and capped, a
  single job's log has its own endpoint, and the console and the queue bar
  share one poller instead of running two
- Cancelling a channel waits for the killed yt-dlp to exit. The next job for
  that folder used to start while the old process was still merging, so two
  processes wrote into one folder, and the partial-file cleanup deleted the
  fresh job's `.part`. The cleanup now touches only the files the cancelled
  job announced
- A long search session keeps the two pages you looked at last instead of
  every page ever loaded. A notice offers the way back to the top of the
  results, and the rows that were released stop growing the document
- The search list remembers where you were reading. Opening a video and going
  back restores the pages that were on screen and the scroll position instead
  of dropping you at the top of a fresh first page

- The search results load the next page by themselves when you scroll near
  the end of the list, so "Pokaż więcej" no longer needs a click. The button
  stays under the list: after a failed page the automatic loading stops, and
  the button retries
- The runtime moved to **Node 24**: `.nvmrc`, the `engines` fields, the
  server image and the CI jobs all read the same pin, and `@types/node`
  follows it. Node 22 support ends in April 2027, so the move lands well
  before the date

- `extraArgs` in a folder's `config.json` is an allowlist now. A config may
  still throttle a channel, cap retries, skip Shorts and drop sidecars, and
  the editor hint lists exactly which flags those are. Everything else is
  refused with a message naming the argument, both by the API and when a
  hand-written `config.json` is read back

### Removed

- The weekly dependency report workflow. It never produced data, because the
  CI runner had no pnpm installed, and the OSV-Scanner workflow, the
  `pnpm audit` check and Dependabot alerts cover what it set out to report

### Security

- **One request can no longer take the server down.** body-parser 2.3.0 left
  its gzip decoder attached after a successful read, so a compressed body
  followed by a few stray bytes raised an error nothing caught. The token
  check still answered 401, and the process died right after: body parsing
  runs before that check, so a request without a token was enough
  (GHSA-27r3-jxmh-p828). The lockfile now resolves 2.4.0. The same lockfile
  update clears every open advisory that `pnpm audit` and OSV-Scanner report
  (35 entries, 27 distinct), all within the declared version ranges
- `POST /api/folder/queue` takes at most 40,330 videos per request. zod
  4.6.6 checks that size before it walks the array; on 4.6.5 a 1 MB body of
  bare numbers held about 280 MB of heap while zod built one issue per
  element. The number is the 1 MB body limit divided by the smallest entry
  the client sends, so the cap never refuses a request the channel console
  can make: one that held that many entries would already be over the body
  limit
- Volta, the Node version manager, pins local development to Node 24.22.3.
  The Node 24.21.0 it replaces bundles undici 7.29.1, the library behind the
  global `fetch` that the OpenAI client uses, and a hostile summary endpoint
  could crash the process through it.
  Rebuild the Docker images to pick up the current `node:24-slim`. Running
  the server on your own Node, outside Docker? Update it to 24.22.3 or later
- A freshly published package stays out of the lockfile for a day
  (`minimumReleaseAge: 1440`, strict), and Dependabot waits three days
  before it proposes one
- GitHub's dependency graph reads the whole lockfile again. pnpm 12 put a
  separate document about its own version first in the lockfile, and
  GitHub reads only that first document, so Dependabot raised no alert for
  any of the 700 packages after it. `pmOnFail: ignore` keeps that document
  out
- One `CI ok` check gathers every CI job, `pnpm audit` included. It fails
  if a job failed, or if a job was skipped although the change touched
  code. A failed change-detection job used to cause exactly that: every job
  that depended on it was skipped, GitHub counted the skips as passes, and
  the pull request could still merge
- **Closed a remote code execution path through `extraArgs`.** The old check
  was a list of forbidden flags, and yt-dlp's parser walks around such a list:
  `--alias` defines an arbitrary flag, short options cluster (`-ia` is two),
  any unambiguous prefix of a long option resolves, and a bare entry is
  another URL to download. Folder configs now accept only exact names from a
  fixed allowlist, with each value shape checked
- **Closed a second remote code execution path through `yt-dlp.conf`.** yt-dlp
  reads that file from its working directory, which for a download is the
  channel folder, so anyone who could write into that folder (a network share,
  a NAS, a synced drive) could hand it an `--exec`. Every yt-dlp call now
  passes `--ignore-config`, the playlist fetch included
- The server image builds in two stages and runs as the unprivileged `node`
  user, and the yt-dlp version it ships is pinned with a build argument
  instead of following the nightly channel. Check that the mounted video
  folders are writable by uid 1000 (see `docs/DEPLOYMENT.md`)
- The download queue state moved to `/app/state` in the image, mounted as the
  `queue-state` volume, so queued jobs outlive a container recreate
- Behind a proxy the rate limit can count the real client again: set
  `TRUST_PROXY` to the number of hops (the compose stack defaults to one) or
  leave it unset when the server is reached directly

### Security

- **Cross-site requests are refused on every path, token or not.** The Docker
  UI receives the API token from nginx, so a request carrying the token said
  nothing about who sent it: a page on another origin could reindex, drain the
  download queue or rewrite a folder config. A `Sec-Fetch-Site: cross-site`
  request is now answered 403 before the token is even read, nginx refuses it
  as well, and a `same-site` request (another port on this host) needs an
  origin from the trusted list instead of an open door
- **The download queue no longer trusts the URL in its own state file.** The
  queue rebuilds the video URL from the video id on restore, so a hand-edited
  `.queue-state.json` cannot point yt-dlp at `file://` or an internal address

- The extension declares Chrome 102 as its floor, which is what its use of `chrome.storage.session` requires
- Dependabot watches the workspace once instead of once per directory, so its pull requests match the single lockfile again; the GitHub Actions it runs are pinned to commit SHAs
- The client talks to the API through one helper instead of repeating the fetch, status check and schema parse in every hook, which is where a shared retry, de-duplication or timeout would go next
- The server build leaves `test-infra` out of `dist`, so a local build produces only what the server ships
### Fixed

- A job enqueued in the last moments before a shutdown is no longer lost. The
  snapshot it was waiting on had not been taken yet, and the shutdown that
  followed skipped it, so the next boot did not know about the job. The queue
  now flushes what it holds to the state file before it starts killing, which
  also keeps the interrupted jobs coming back as queued instead of cancelled
- A queue built with a zero or negative idle or wall-clock timeout used to kill
  every job on the watchdog's first tick. Both windows now have a one-second
  floor
- A background index retry that rejects is logged as a warning now. It used to
  lean on the scanner catching its own failures, and a refactor there would
  have turned the rejection into a crash
- The queue reports the paused state it actually holds. After a restart with a
  paused queue the API said "not paused" until someone touched the pause
  button, because the router kept its own copy of the flag
- The queue state file is written once per burst of transitions, not once per
  transition, and it holds only what a restart reads. A 6,020-job backlog
  rewrote the multi-megabyte snapshot on every enqueue, finish, cancel and
  retry
- Loading the next page of results no longer re-announces "loading" to a
  screen reader for every page: the results region carries `aria-busy`, the
  page itself does not, and an incremental load is announced once, with how
  many videos arrived
- Error messages and the play overlay on a video card come from the
  translation catalogs now, so the Polish UI no longer shows English text
- Toast colors come from the design tokens (`--color-toast-bg`,
  `--color-toast-text`), which gives them a dark-mode variant and keeps
  `DESIGN.md` honest

- "Anuluj wszystko" works on a channel with thousands of queued jobs. It
  used to re-scan the whole queue and hold one more copy of the state file
  in memory for every job it cancelled, so 1,456 queued updates of one
  channel froze the server for minutes until it ran out of memory. The
  crash lost the cancellations too: the jobs came back on the next start.
  The whole channel now goes in a third of a second, with one write. A
  graceful stop (Ctrl+C, `docker compose restart`) no longer saves the jobs
  it kills as cancelled, so the next boot resumes them
- After a restart, "Anuluj wszystko" on one channel stays cancelled. Writing
  `.queue-state.json` made `tsx watch` kill the server before the rename
  finished, so the next boot restored the old queue and the button did
  nothing. The watcher now ignores that file, and the cancel response waits
  until the snapshot is on disk
- The header of a channel's video list keeps one shape: the counts and the
  queue summary ("kolejka: 3 w toku, 326 czeka") share a line, and the bulk
  buttons always start under them. The buttons used to slide next to the
  counts on a wide row while the queue summary sat on a line of its own.
  The list itself sits half a rhythm under the playlist actions, without the
  divider line and the three rhythms of air it used to open with.
- Updating a playlist or queueing videos from a channel's expanded section
  now updates the "Filmy" and "Kolejka" columns on the same page. Those
  actions used to refresh only the section itself; the console row above
  kept the numbers it had when the page opened
- The "Filmy" column of the download console follows the downloads. The
  counts were read once, when the page opened, and changed only after an
  action taken on that page; a download finishing in the background never
  moved them. The queue poll now spots a job leaving the queue and re-reads
  that folder alone (`GET /api/folder/summaries?folderPath=`), two disk reads
  instead of two per configured folder
- `GET /api/videos/channels` no longer answers 500 while a configured folder
  has no index yet. A freshly attached drive adds folders nobody has indexed,
  and the channel filter failed as a whole until every one of them was
  indexed; it now skips the missing aliases the way search already did
- An outage no longer makes every search wait out the client's retry budget:
  while an outage is fresh (5 s) reads are refused immediately, and
  `/metrics` publishes `elasticsearch_up` (1/0) for a dashboard
- A stopped Elasticsearch no longer floods the terminal or blanks the
  download page: `/api/status` serves the folders from disk and reports
  `elasticsearch: "down"`, anything that reads documents answers
  `503 { error, code: "elasticsearch_unavailable" }`, and the server prints
  one compact line per 30 s instead of a stack per request (the boot log
  names the unreachable URL once, and `/health` keeps reporting the state)
- "Szukaj w tym kanale" on the download console opens the list page filtered
  to that channel. The link used to carry the folder path, which the search
  filter (`channelName`) never matches, so it landed on an empty result. The
  channel of every folder now comes with `GET /api/videos/channels`, and a
  folder whose videos are not indexed has no search entry at all
- The page landmark no longer draws the blue focus ring after a route
  change. The app moves focus there on purpose so screen readers announce
  the new page, but the landmark is not a tab stop, so the ring only ever
  read as a stray border along the top of the page on first load
- Stale npm commands in the docs (README, the Polish README, CONTRIBUTING,
  RELEASING, the PR template and the chrome-extension guides) now say pnpm,
  and the release gate one-liner matches the one in AGENTS.md again
- `GET /api/videos/recreateIndices/status` reports the real state of the
  index rebuild; per-folder failures no longer abort the remaining folders
- Removed dead client reducer code (unused `RESET` actions, `video` state
  field) and switched the remaining hand-cast API responses to zod parsing
- Accessibility and UX polish: primary color darkened to WCAG AA contrast,
  the search input gained an accessible label and a "minimum length" hint,
  the detail player shows the downloaded thumbnail as its poster, the
  document language follows the UI language, and the extension's content
  script observes only the watch-page subtree instead of the whole body
- Enter commits the search phrase immediately instead of waiting out the
  debounce
- Dark theme: a system/light/dark picker (persisted, follows the OS until a
  choice is made) re-tunes the design tokens; all hardcoded surface/text
  colors moved onto the token layer
- CI now enforces the coverage ratchet (server + client) and runs the
  server integration suites on every PR: yt-dlp argument templates against
  an offline fake binary and the Elasticsearch suite against a real
  single-node cluster. Nothing is skipped on CI
- The search bar channel filter is now the same select control as sort and
  category, with an "All channels" option that clears the filter, and the
  theme picker no longer carries its leftover width cap
- The select dropdowns no longer leak the keyboard focus ring into mouse
  hover (Radix focuses the hovered option, and the portal clipped the
  outline into stray top/bottom segments); keyboard navigation keeps a
  visible ring, and native form controls like the date picker now follow
  the dark theme
- A global top bar now leads the app: the film list is the home route, the
  download page moved to /download, and a gear menu holds navigation, the
  index actions (list page only), the theme and the language. The old
  toolbar and its video counter are gone
- The download queue no longer marks a job done when it was cancelled while
  the post-job hook was still running, no longer brings a cancelled job back
  after a restart, and no longer starts a retry while the queue is paused. A
  batch whose videos failed to index is retried instead of counted as indexed
- A failed search says why it failed instead of showing "nothing matched", a
  failed "show more" keeps the pages already loaded, and the results area
  marks itself busy while a new search runs
- Restricted yt-dlp flags can no longer be smuggled into a folder config
  through the prefix spellings yt-dlp accepts (`--prox`, `--print-to-fi`) or
  the short forms (`-p`, `-u`, `-a`, `-o/path`): the argument builder now
  refuses them before anything is spawned
- Queue rows measure their own height, so an error log no longer paints over
  the row below it, and a long row title clamps to two lines like the search
  result titles already did
- The folder list header wraps its bulk buttons on a phone instead of running
  off a 360px screen, and the search highlight got its background back
- Failed status and detail loads offer a retry, every page renders inside a
  `<main>` landmark, and a route change that drops focus moves it to the new
  page instead of leaving it on the document body
- The queue controls on the status page poll while the page is open, so
  "clear finished" tracks jobs finished elsewhere, they report a failed
  request instead of silently staying disabled, and their error text is
  translated rather than English
- Server request logs keep the request path and drop the query string, so
  folder paths and search phrases no longer end up in the log file
- The paging integration journey waits for the appended page instead of
  failing on a loaded machine
- The Docker stack builds again: `context: ..` pointed one directory above
  the checkout, `.dockerignore` hid the `chrome-extension` manifest the
  Dockerfiles copy, and neither image carried `tsconfig.base.json`, which both
  package configs extend. `docker compose build` now produces both images. The
  web UI container also receives the API token and adds it to the requests it
  proxies, so the shipped `REQUIRE_API_TOKEN=true` default no longer answers
  the UI with 401
- The server refuses to start when `HOST` is not a loopback address and
  neither `API_TOKEN` nor `REQUIRE_API_TOKEN=true` is set, instead of
  serving an open API to the network by accident
- The queue controls no longer report a load failure while the queue is
  healthy: Express answered the browser's conditional polls of `/api` with
  `304 Not Modified` and no body, which `fetch` reports as a failed response.
  API responses no longer carry ETags and are sent with
  `Cache-Control: no-store`; files keep their own caching headers
- Request logs carry the full path again. Reading it after Express had
  rewritten the URL inside the mounted router logged `/api/videos/search`
  as `/search`

- The Chrome extension recognises Shorts, `youtu.be`, embed and live links. It matched only `watch` and `youtu.be` before, and its content script never ran on `youtu.be` at all
- Clearing the API token in the extension options removes the stored one instead of leaving the old value behind
- Search no longer breaks past the 10,000th result. Elasticsearch refuses a page that crosses its result window, and the server asked for one anyway, so scrolling deep into a large library ended in a 500. Pages are now shortened at the window edge, the client stops loading there, and the count stays honest
- A video-download stream that loses its client releases everything it held: the queue listeners, the keep-alive heartbeat and the open-stream gauge. The cleanup waited for the request to close, which happens when its body arrives, not when the browser goes away
- Starting an index rebuild while a recreation runs is refused, and the other way round, instead of interleaving alias promotions and leaving orphaned indices behind
- Two first-time index creations for one folder can no longer delete each other: the second caller joins the first instead of racing it
- The Playwright HTML report CI uploads is written again (the list reporter produced no report), and a second CI job runs the same suite against the production bundle, where build-only failures show up
- jsdom is pinned to the version the client suite passes on: 30.1.0 broke 27 tests in the Radix menus
- The API docs point at `POST /api/videos/refreshCache` (they said GET, which answers 404), and the stray ", " fragments left by an earlier edit are gone. The prose gate now also scans `docs/API.md`, `docs/INSTALL.md`, `docs/DEVELOPMENT.md` and `docs/README.pl.md`

- The Docker stack stops falling over on a slow Elasticsearch start. The
  healthcheck asked the root path, which answers before the cluster accepts
  index work, and a JVM with a translog to recover spent the whole two minute
  budget, so the container went unhealthy and `depends_on` refused to start the
  server behind it. The check now waits for a yellow cluster, a start period
  gives the boot a minute before the retries count, and the retry budget grows
  to five minutes. Elasticsearch restarts unless it was stopped on purpose,
  gets a minute to close cleanly, and its heap moves from 512 MB to 1 GB.
  `docs/DEPLOYMENT.md` gains a troubleshooting section for the failures the
  stack cannot fix alone: a bootstrap check against `vm.max_map_count`, a port
  9200 that is already taken, and a Docker Desktop that stopped answering
- Documentation-only pull requests can merge again. `paths-ignore` on the CI
  trigger kept the whole workflow from starting, the ruleset on `main` requires
  its checks by name, and a check that never reports stays pending, so a change
  to a README sat blocked behind eleven checks that would never run. The
  workflow now starts for every pull request and a small `changes` job decides
  which jobs do the work: the jobs it skips report as skipped, which GitHub
  counts as a success. Two jobs run either way. `lint` carries the prose gate,
  the only check that reads documentation, and the unit-test matrix has to run
  because a skipped matrix reports its name unexpanded, which is a name the
  ruleset does not require and a pull request that never unblocks
  which jobs do the work: the lint job runs either way because it carries the
  prose gate, and the jobs it skips report as skipped, which GitHub counts as a
  success
- The quickstart and the installation reference start Elasticsearch with a
  command that survives a Docker restart. The old one-liner published 9200 but
  left the container unnamed and volume-less, so replacing it cost the index,
  and a node started from the Docker Desktop Run button took no settings at
  all: security enabled, no published port, and an app that answered
  `elasticsearch: "down"` while the container itself looked healthy. The
  documented command names the container, keeps its index in a named volume,
  bounds the JVM heap so two nodes cannot exhaust the Docker VM, and carries
  the cluster health check the compose stack uses

### Changed

- The server watches the configured video folders instead of re-scanning them on
  a timer. `VIDEOS_FOLDER_PATH` keeps its syntax, but the folder list no longer
  waits for a cache to expire: a drive mounted while the server runs reaches it
  once the watcher reports the change, and the debounce on that report is 300
  ms. A backstop scan every minute covers network shares, which deliver no
  filesystem events at all

### Added

- `GET /api/events` streams library changes over Server-Sent Events. The frame
  a connection opens with carries the current revision, the folders and the
  paths that are unavailable, and every later frame adds what appeared and what
  left. `GET /health` and `GET /api/health` report the library revision the
  answer was built at
- A drive plugged in while the app is open reaches the page without a reload:
  the browser holds `GET /api/events` open for the session, and the download
  console, the channel filter, the categories and the folder counts re-read
  what they render when the library revision moves. A tab that cannot open the
  stream falls back to the `/api/health` poll, which carries the same revision

### Fixed

- Two readers of the same folder no longer fight over `archive.txt`. The file
  goes through the shared atomic writer, which names its temp file per write;
  the fixed name meant that two readers rebuilding a folder with no index yet
  (two browser tabs, or a page and the library frame that follows it) made the
  slower writer fail with `ENOENT`, and the console then showed zeroes for a
  channel whose videos are on disk

### Added

- A channel whose drive is unplugged keeps its row on the download page.
  `GET /api/status` now reports the configured and previously seen folders that
  are not on disk, so the console renders a row per channel with a "dysk
  odłączony" chip instead of letting the channel vanish with its volume. The
  row keeps the queue counters it already had, its expand control and its
  action menu are disabled with the reason one hover or one Tab away, and it
  never opens the folder section, because every read behind that section would
  fail. When no folder is left at all, the page says the drives are unplugged
  instead of claiming that no path is configured

### Added

- A drive that arrives while the app is open is announced in the shell with the
  number of channels it brought and one action ("Zaindeksuj nowe kanały"). That
  action runs the existing reindex with `onlyMissing`, so a channel whose index
  survived an earlier session is skipped and keeps serving searches. Nothing
  scans on its own: the notice stands down once the action is taken or
  dismissed, and the next arrival raises it again
### Security

- The output name of a queue job is validated as a single path segment before
  it reaches yt-dlp. The `.videos-index.json` entry and the restored state file
  were trusted, so a base name carrying `../` moved the `-o` template outside
  the channel folder and let yt-dlp write its sidecars there
- An empty `API_TOKEN` counts as unset everywhere. It passed validation because
  only `undefined` was checked, so an environment that renders `API_TOKEN=`
  disabled the guard which refuses to serve an unauthenticated API on a
  non-loopback host

### Fixed

- A reindex no longer deletes the index it has just promoted. The orphan listing
  that followed the alias swap could throw, and the catch path discarded the
  index the alias already pointed at, which left the channel searching empty
- The boot-time orphan sweep no longer deletes the index version a reindex is
  still writing into
- Enqueueing into a folder whose drive is not mounted answers 409 with the
  `folder_unavailable` code, instead of a generic 500 or a download onto the
  internal disk

### Fixed

- A shutdown waits for the queue state file. The flush ran unawaited and the
  drain that was meant to keep the process alive returns at once when no yt-dlp
  child is running, so a pause flag or a job enqueued in the last moments could
  be lost
- `TRUST_PROXY=true` is refused with a message naming what to set instead, and
  the client's nginx forwards `X-Forwarded-For`. The shipped stack ran with the
  permissive value while the proxy sent no such header, so the rate-limit key
  was whatever the caller claimed, and honest browsers shared one bucket

### Changed

- The server and client containers carry `restart: unless-stopped`, so the app
  tier comes back after a host reboot instead of waiting for `docker compose up`
- CI builds both images on every code change and smoke-tests them without
  Elasticsearch: the unprivileged user, the pinned yt-dlp, the degraded health
  answer, the token check and the SPA served through the proxy

### Changed

- The watched library is three modules now instead of one 761-line file:
  `libraryScan.ts` turns the environment into the folders that exist (roots,
  segment globs, the cold-boot scan and the async one), `libraryWatch.ts` owns
  the handles, the 300 ms debounce and the 60 s backstop, and
  `libraryState.ts` owns the snapshot, its revision and the subscribers. The
  public surface is unchanged, and the suite that pins that behaviour did not
  need a single edit
- `GET /api/status` and `GET /api/folder/summaries` share one in-flight build
  per key. Two tabs that open together, or a retry after a slow answer, used to
  read every folder from disk twice before the first body existed
- The dependency gate ignores Playwright's HTML report, whose bundled trace
  viewer is its own module graph, and a repository invariant now fails when a
  generated directory is missing from that exclude list
- `pnpm run verify` runs the coverage ratchet, and the Chrome extension is
  measured at all: it had no thresholds, and the client's config rewrote itself
  during a run instead of asking for a deliberate commit. The measured numbers
  are committed, and the server's stale floor moves up to them
- The fake Elasticsearch answers search the way the real cluster does: any term
  matches rather than all of them, a typo inside the AUTO budget matches, and
  matching happens on tokens instead of substrings. The deep suites had been
  validating a search engine nobody runs, in both directions
- Index operations in the fake answer like the cluster as well: creating an
  index that exists is a 400, deleting one that is not there is a 404 unless
  the caller asks for `ignore_unavailable`, and `delete_by_query` applies its
  query instead of emptying the index

### Fixed

- A drive that arrives while the tab is hidden is announced when the tab comes
  back. The arrival was computed per stream connection, and a hidden tab drops
  the connection, so the one action that indexes the new channels never appeared
  in the case that matters most on a self-hosted box
- An arrival notice reaches a screen reader. The live region was mounted
  together with its text, which is the documented way to lose the announcement
- The reindex has one run state instead of one per surface. The shell notice and
  the results page started two runs for one decision and reported two progress
  toasts, and the notice's disabled reason described an instance rather than the
  run that was going

### Changed

- A page reads the library-backed endpoints once per load instead of twice. The
  revision moved moments after mount and aborted the read that had already
  reached the disk, which over external drives meant two full passes for the
  same answer

### Added

- **The channel filter offers one section per folder category**: the picker
  lists only the names a configured channel folder holds, and reports the
  category behind each one, so a folder of single downloads stops burying the
  real channels under hundreds of one-off names. A name whose folder declares
  no category is listed under "Bez kategorii"

### Fixed

- **The console's search link works again**: the aggregation behind
  `GET /api/videos/channels` asked Elasticsearch for `folderPath.keyword`, a
  subfield the index mapping never declares. An unmapped field yields no
  buckets, and a cluster does not complain, so the map came back empty and the
  link was never rendered. The query reads `folderPath` now, and the fake
  Elasticsearch resolves subfields from the stored mapping, so the integration
  suites catch this class of mistake

### Fixed

- **A reindex fills the indices a rebuild emptied**: `onlyMissing` read a
  folder as cached when its alias existed, which is exactly what "Odbuduj
  indeksy" leaves behind (a fresh empty version behind every alias). A refresh
  right after a rebuild skipped all 90 folders and reported "nothing to do"
  over an empty library. A folder now counts as cached only when its index
  holds documents, which also stops the channel console from calling an empty
  channel indexed
- **A reindex no longer reports a rebuild's outcome as its own**: both index
  jobs share one lock, so a refresh request refused while the rebuild ran read
  `/refreshCache/status`, which still described the previous reindex, and
  toasted its numbers
  as a success. The 409 now names the job holding the lock
  (`index_recreation_running`, `reindex_running`, and the mirror on the
  rebuild's route), and the client refuses honestly instead of joining a job it
  cannot follow
- **A channel whose thumbnails are numbered variants is searchable**: yt-dlp's
  `--write-all-thumbnails` names them `<video>.mp4_4.webp` instead of
  `<video>.webp`, which the scanner did not recognise, so every video of such a
  channel was skipped as "missing thumbnail", 360 of them in one folder on
  this library. The plain sidecar still wins, and the highest numbered variant
  is the fallback
- **A long reindex shows progress while it runs**: the results page
  re-reads the current search as each folder lands instead of waiting for the
  whole run (which is the better part of an hour on a 43k-video library), the
  gear menu shows the folder counter, and the rebuild's toast says the indices
  it left are empty and need a refresh

### Changed

- **"Pokaż filmy" is one click to a loaded list**: the toggle on a channel row
  means "show the videos" and nothing else now, so the list loads with the row
  and the "Pobierz listę filmów" button is gone. A channel without `list.json`
  has no videos to show, so its toggle is disabled and names the reason on
  hover, and the fetch that creates the file ("Pobierz playlistę", or
  "Aktualizuj playlistę" once it is there) leads the row's ⋯ menu above a
  divider, ahead of the bulk actions. The playlist block that used to sit under
  the row is gone with its status text and its own buttons
- **An open channel is down to its rows**: the four bulk buttons and the tally
  line above the videos duplicated the ⋯ menu and the console row's own columns,
  so both sections are gone, and the videos now sit on the expanded cell itself.
  That cell is the surface they read on, no inner card frames them, and each
  video keeps its Pobierz or Aktualizuj control
- A playlist fetch drops the cached `/api/status` body and the cached folder
  counts. The console reads both to decide whether a row can open and what it
  holds, and the server kept each for five seconds, so a row whose playlist the
  reader had just fetched stayed shut and counted zero until the window lapsed
- **The server suite runs on Vitest**: the last Jest package left the tree, so
  all three workspaces share one runner, one mocking API and one coverage
  provider. The port is mostly mechanical (318 `jest.*` call sites became `vi.*`
  across 21 files), with four real differences: `vi.importActual` returns a
  promise where `jest.requireActual` was synchronous, a mock that stands in for a
  class needs a constructible function (Biome offers to rewrite those back into
  arrows, so the sites carry a per-line ignore with the reason), a bare
  `vi.mock` automocks a module where `createMockFromModule` used to, and Vitest
  fakes a shorter list of globals by default, which is what `toNotFake` now names
  in two suites. `@videodeck/test-infra` loses the runtime probe it needed to
  serve both runners, and the coverage ratchet moved onto the v8 provider: 92.26
  statements, 85.57 branches, 93.91 functions and 92.38 lines, against the
  istanbul figures it replaces (92.43, 84.33, 94.04, 92.49) over a set that still
  counted two test-only helpers
- Three bits of housekeeping around that move. The client's `pnpm run test` runs
  the suite once and exits, like the other two packages, and `pnpm run test:watch`
  keeps the watcher (`test:run` stays as an alias for CI). The Docker build
  context stops carrying the pnpm store, about a gigabyte on this setup. The
  server coverage ratchet no longer counts `src/index.ts`, the process entry
  point no unit test can reach without spawning a server, which lifts the floors
  by roughly a point
- Four repo skills were unreachable because their frontmatter descriptions
  carried an unquoted colon. A YAML parser reads that as a nested mapping and
  refuses the file, so the skill tool answered "unknown or no longer available"
  for skills its own catalog listed, among them the security and migration
  playbooks. The descriptions are quoted now, and a repo-invariant check rejects
  the shape so it cannot come back
- **A config.json edit no longer rearranges the console**: picking
  `Edytuj config.json` from a row's ⋯ menu used to unfold the channel, drop the
  fields on top of its videos and leave the reader to tidy up afterwards. The
  form arrives in a `<dialog>` now: the browser handles the top layer, the
  backdrop, the focus trap and Escape, a save or a cancel takes it down, and
  focus lands on the ⋯ trigger again. A folder without config.json still says so
  in its sheet, and the dialog repeats that line above the fields.

## [1.0.0] - 2026-09-14

First public release.

### Added

- Full-text search over downloaded videos (titles, descriptions, comments,
  transcripts) backed by Elasticsearch, with highlighting, sorting and
  category/channel/date filters
- Server-side yt-dlp download queue with pause/resume, per-folder concurrency
  limits, retries with backoff, and fast-fail for permanent errors
  (members-only, private, removed videos)
- Per-channel `config.json`: resolution cap (h264/aac preference), subtitle
  languages, comments, extra yt-dlp args, browser impersonation, concurrent
  fragments and SponsorBlock removal
- In-browser player with multi-language subtitle tracks and AI (OpenAI)
  video summaries with disk caching and cost metrics
- Status page with per-folder configuration editor, playlist
  (`list.json`) management and bulk actions with confirmation
- Chrome MV3 extension: enqueue videos straight from YouTube with live SSE
  progress
- Polish/English UI (react-i18next) with typed keys and locale parity tests
- Security hardening: Host-header allowlist (DNS rebinding), SSRF-guarded
  video URLs, restricted yt-dlp flags, Helmet, rate limiting, env validation
- Prometheus metrics (`/metrics`), `/health` and `/health/live` probes

[Unreleased]: https://github.com/przbat-public/videodeck/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/przbat-public/videodeck/releases/tag/v1.0.0
