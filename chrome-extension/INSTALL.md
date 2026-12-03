# Chrome extension installation guide

## Step 0: Build the extension (required)

The extension source is TypeScript in `src/`. Chrome loads the generated
`*.js` files, so before the first install (and after every code change):

```bash
pnpm install            # from the repo root (the whole workspace)
pnpm run build:extension
```

## Step 1: Icons (optional)

The repo already ships icons in `icons/` (`icon16.png`, `icon48.png`,
`icon128.png`). To rebrand:

- Option A: open `create-icons.html` in Chrome. The icons are generated and
  downloaded to your Downloads folder; move them to `chrome-extension/icons/`.
- Option B: create your own 16x16, 48x48 and 128x128 PNGs in any graphics
  editor and save them to `chrome-extension/icons/`.

Keep the three files: `manifest.json` names them, and Chrome refuses to load
the extension when one of them is missing.

## Step 2: Install the extension

1. **Open Chrome** and go to the extensions page:

   ```
   chrome://extensions/
   ```

   Or: Chrome menu (three dots, top right) → **Extensions** → **Manage
   extensions**.

2. **Enable developer mode:** toggle **"Developer mode"** in the top right
   corner to ON.

3. **Load the extension:**
   - Click **"Load unpacked"**
   - In the folder picker go to:
     ```
     /Users/<user>/Projects/video-search-app/chrome-extension
     ```
   - Select the `chrome-extension` folder and click **"Select"**.

4. **Verify the installation:**
   - The extension should appear on the list
   - Its icon should appear in the Chrome toolbar (next to the URL bar)

## Step 3: Configure the extension

1. **Open the options:**
   - Right-click the extension icon in the toolbar and choose **"Options"**

   OR:

   - Go to `chrome://extensions/`
   - Find the "Video Downloader" extension
   - Click **"Details"**
   - Click **"Extension options"**

2. **Fill in the settings:**
   - **Server URL:** the video-search-app server URL
     - Example: `http://localhost:3001`
     - Make sure the server is running!
     - For a host other than `localhost` or `127.0.0.1`, "Save" asks Chrome
       for permission to reach it. Allow it, or downloads will not work.

   - **Folder path:** the folder videos should be saved to
     - Example: `/Users/<user>/Videos/youtube`
     - **IMPORTANT:** the server must know this path: an entry of its
       `VIDEOS_FOLDER_PATH`, or a channel folder one of its patterns
       matches. For the Docker stack, give the path inside the container
       (for example `/videos/<channel>`).

   - **API token (optional):** fill in only when the server has `API_TOKEN`
     set, provide the same value (sent as `Authorization: Bearer`). The
     extension saves a token with an `https://` Server URL, or with an
     `http://` one on this machine (`localhost`, `127.0.0.1`, `[::1]`).

3. **Test the connection:**
   - Click **"Test connection"**
   - On success you will see: "Connection to the server works!"
   - On failure check:
     - whether the server is running
     - whether the URL is correct
     - whether `EXTENSION_ORIGINS`, when the server sets it, lists this
       extension's `chrome-extension://<id>` origin
     - "HTTP error: 503" means the server runs but Elasticsearch is down

4. **Save the settings:**
   - Click **"Save"**
   - A confirmation message appears

## Step 4: Use the extension

1. **Open a page with a video:**
   - Go to a YouTube video page
   - Example: `https://www.youtube.com/watch?v=VIDEO_ID`
   - Shorts pages and `https://youtu.be/VIDEO_ID` links work the same way

2. **Click the extension icon:**
   - In the Chrome toolbar, click the extension icon
   - A popup with the video info should appear

3. **Download the video:**
   - Click **"Download video"**
   - The progress is shown live in the popup
   - A success message appears when finished

## Troubleshooting

### The extension does not appear on the list

- Make sure you selected the right folder (`chrome-extension`, not its
  contents)
- Make sure `manifest.json` is in the `chrome-extension` folder

### "Failed to load extension" error

- Check the error console in `chrome://extensions/` (click "Details" →
  "Errors")
- Make sure all files are present
- Make sure `manifest.json` is valid

### "No video found on this page"

- Make sure you are on a page with a video (e.g. YouTube)
- Refresh the page and try again
- Check whether the content script is loaded (DevTools → Console)

### Server connection error

- Check whether the server is running
- Check whether the server URL is correct
- "Missing or invalid API token": set the server's `API_TOKEN` in the
  extension options (with an `https://` Server URL, or `http://localhost`)
- "Requests from this extension are not allowed": add this extension's
  `chrome-extension://<id>` origin to the server's `EXTENSION_ORIGINS`
- Check whether `folderPath` is in the server's `VIDEOS_FOLDER_PATH`

### Downloading does not work

- Check whether the server has `yt-dlp` installed
- Check the server logs in the terminal
- Check whether the folder path exists and has the right permissions

## Requirements

- Chrome 102 or newer (Manifest V3; the extension stores its active-download
  snapshot in `chrome.storage.session`, added in Chrome 102)
- The video-search-app server must be running
- The folder path must be in the server's `VIDEOS_FOLDER_PATH`
- If the server sets `EXTENSION_ORIGINS`, it must list this extension's
  `chrome-extension://<id>` origin
