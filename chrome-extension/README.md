# Chrome Extension - Video Downloader

A Chrome extension that enqueues videos from the browser into the
video-search-app server's download queue.

## Installation

1. Install dependencies and build the extension (the source is TypeScript in
   `src/`; Chrome loads the generated `*.js` files from this directory):

   ```bash
   pnpm install            # from the repo root (the whole workspace)
   pnpm run build:extension
   ```

2. Open Chrome and go to `chrome://extensions/`
3. Enable "Developer mode" in the top right corner
4. Click "Load unpacked"
5. Select the `chrome-extension` folder of this project

After changing code in `src/`, re-run `pnpm run build:extension` and click
the refresh icon next to the extension in `chrome://extensions/`.

## Configuration

1. Right-click the extension icon and choose "Options"
2. Fill in:
   - **Server URL**: the video-search-app server URL (e.g. `http://localhost:3001`).
     For any host other than `localhost` or `127.0.0.1`, "Save" asks Chrome for
     permission to reach it; the extension cannot download without it
   - **Folder path**: the folder videos should be saved to, exactly as the
     server sees it: an entry of its `VIDEOS_FOLDER_PATH`, or a channel folder
     one of its patterns matches. For the Docker stack that is the path inside
     the container, such as `/videos/<channel>`
   - **API token** (optional): the server's `API_TOKEN` value, sent as
     `Authorization: Bearer ...`; fill in only when the server has a token set.
     The options page saves a token only with an `https://` Server URL or a
     loopback one (`localhost`, `127.0.0.1`, `[::1]`), so it never crosses
     the network in clear text
3. Click "Test connection" to check whether the server responds
4. Click "Save" to store the settings

## Usage

1. Open a page with a video (e.g. YouTube)
2. Click the extension icon in the toolbar
3. Click "Download video"
4. The download progress is shown live in the popup

## Features

- Automatic video detection on YouTube pages (watch pages, Shorts, live and
  embed URLs, `youtu.be` links); the server accepts YouTube videos only
- Downloads through `/api/folder/download-video` (the job runs in the
  server-side queue; closing the popup does not stop the download). A video
  the folder already holds is not downloaded again: the server answers
  "Already downloaded" at once
- Real-time download progress (Server-Sent Events, SSE)
- List of parallel downloads in the popup and an active-job counter on the
  extension icon. Its cancel button stops following a download; the job keeps
  running in the server queue, where the web UI can cancel it
- Server URL and folder path configuration with a connection test

## Requirements

- Chrome 102 or newer (Manifest V3; the background worker keeps its
  active-download snapshot in `chrome.storage.session`, added in Chrome 102)
- The video-search-app server must be running
- The folder path must be in the server's `VIDEOS_FOLDER_PATH`
- The server must be reachable from the browser; if it sets
  `EXTENSION_ORIGINS`, that list must hold this extension's
  `chrome-extension://<id>` origin

## Development

- Source code: `src/*.ts` (TypeScript, strict, the same strict flags as the
  rest of the repo). Pure logic (SSE framing and the messages between the
  popup, the content script and the background service worker) lives in
  `src/lib/` with unit tests (Vitest): `cd chrome-extension && pnpm run test`.
- The SSE event contract (`DownloadVideoEvent`) comes from `shared/`
  (`api.ts`, types via `import type`), and so do the stream's frame parser
  (`sse.ts`) and the YouTube URL rules (`youtube.ts`), both runtime code that
  esbuild compiles into the bundle. The download progress arrives in the
  events as a ready number, because the server parses yt-dlp's output itself.
- `cd chrome-extension && pnpm run typecheck` checks the types, `pnpm run
  build:extension` generates `background.js`, `content.js`, `popup.js` and
  `options.js` (generated files are not committed). From the repo root,
  `pnpm run typecheck` and `pnpm test` also work (they cover all packages).

## Icons

Place icons in the `icons/` folder:

- `icon16.png` (16x16)
- `icon48.png` (48x48)
- `icon128.png` (128x128)

You can use placeholder icons or create your own.
