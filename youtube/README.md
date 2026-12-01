# YouTube Grabber

A local web app for pulling a YouTube video at the best quality the video actually
has, with its audio and its thumbnail. Runs on macOS, Windows and Linux. Part of
[IdleCache](../README.md); the project README has the plain-language install
instructions — this file is the detail.

```
npm run yt          # → http://127.0.0.1:7878, opens in your browser
npm run yt:setup    # download yt-dlp and ffmpeg for this OS
```

No command to type on the desktop: double-click **`Start YouTube Grabber.command`**
(macOS), **`Start YouTube Grabber.bat`** (Windows) or run **`Start YouTube Grabber.sh`**
(Linux). Each starts the app and opens the page, and if the app is already running
it just opens the page instead of starting a second copy.

Paste a link, pick a quality, hit download. Files land in `~/Downloads/YouTube`
(`%USERPROFILE%\Downloads\YouTube` on Windows).

---

## What you get

| Mode | Result |
| --- | --- |
| **Video + audio** | the best video stream YouTube serves (2160p / 1080p60 / whatever the upload has) merged with the best audio into one `.mp4` — both streams copied, never re-encoded |
| **Audio only** | `.m4a` (the original AAC track, straight copy), `.mp3` at 320 kbps, or Opus. MP3 and Opus are transcodes; the app labels them as such |
| **Thumbnail** | the file YouTube serves, untouched (WebP). Also available as lossless PNG, or as JPEG — the only lossy choice |

Extra boxes on the video mode: *also save a 320 kbps MP3 of the audio*,
*save the thumbnail*, *download the whole playlist*.

Nothing above 720p exists as a single file: YouTube only ships *video* and *audio*
separately at those resolutions, which is why ffmpeg is bundled — it muxes the two
into a normal file without touching a single frame. Picking 2160p on a 4K upload
really does give 2160p, at the bitrate YouTube serves it.

## Requirements

Node.js 20 or newer, and nothing else. `youtube/tools/` holds a build of `yt-dlp`
and `ffmpeg` for your platform, and the app uses those. If they are missing (a
fresh clone — the binaries are gitignored), fetch them:

```sh
npm run yt:setup
```

It picks the right build for macOS, Linux and Windows, on x64 and arm64, and on
Windows saves them as `yt-dlp.exe` / `ffmpeg.exe` — which is what the app looks for.
Existing files are left alone; delete them to re-download.

## How it works

```
youtube/server.js        http server: static page, /api/info, /api/jobs, file serving
youtube/lib/ytdlp.js     probe (`yt-dlp -J`) → normalised qualities; builds the yt-dlp arguments
youtube/lib/jobs.js      one-at-a-time job queue, progress from --progress-template, cancel
youtube/lib/tools.js     finds the bundled yt-dlp and ffmpeg, then PATH
youtube/public/          the page: index.html, styles.css, app.js (no framework, no build step)
../lib/platform.js       the only place that knows about macOS vs Windows vs Linux
```

`/api/info` runs `yt-dlp -J --skip-download` once so the page can show the title,
thumbnail and every quality with an estimated size. A download is a normal
`yt-dlp` process: `-f "bv*+ba/b"` for video, `-x --audio-format …` for audio,
`--write-thumbnail --convert-thumbnails jpg` for the poster frame. Progress comes
from a custom `--progress-template`, so the bar moves during the download rather
than jumping at the end.

Downloads run one at a time; the rest wait in the queue.

## The tip jar

The **Buy me a milk** buttons point at `https://www.buymeacoffee.com/` until you
give them somewhere else. Two ways:

- On the page: **About this site → Point this at your own page**, paste a link,
  **Save link**. It is written to `youtube/config.json` and used from then on.
- At startup: `npm run yt -- --support https://buymeacoffee.com/yourname`
  (or set `SUPPORT_URL` in the environment).

The label stays milk — that is the whole joke.

## Options

```sh
npm run yt -- --port 8080            # different port (the next free one is used if taken)
npm run yt -- --dir ~/Movies         # different output folder
npm run yt -- --no-open              # don't open the browser
node youtube/setup.js --dir <path>   # put the binaries somewhere else
```

`/api/health` reports the platform, the reveal-button label, whether both tools
run, and the current support link — that is what the page reads to adapt itself.

## When a download fails

- **“Sign in to confirm you're not a bot”** or an age-restricted video — open
  *Advanced*, pick the browser you are signed in to YouTube with, and retry. The
  app passes `--cookies-from-browser`; Safari needs Full Disk Access granted to
  your terminal, Chrome may ask for Keychain access.
- **“yt-dlp cannot run”** — the binary is there but the OS stopped it. On macOS
  this is almost always Full Disk Access for your terminal, or for the app if you
  use the Mac `.app`: System Settings → Privacy & Security → Full Disk Access.
  The page says this instead of showing a semaphore error.
- **`yt-dlp and ffmpeg are required`** — `npm run yt:setup`.
- **A format is missing after picking a codec** — not every upload has every
  codec; H.264 above 1080p usually does not exist, so the app greys those out.

## On the Mac app bundle

The repo's Releases page always has a current app for both chips —
`YouTube-Grabber-macOS-arm64.zip` and `YouTube-Grabber-macOS-x64.zip` — built by
`.github/workflows/release.yml` on every push to main (and on a `v*` tag for a
versioned one). `scripts/build-mac-app.mjs` is that build, and it runs on macOS
or Linux, so it does not depend on GitHub's scarce macOS runners.

The bundle carries Node, yt-dlp and ffmpeg. Because a bundle is read-only, its
launcher copies the two binaries into
`~/Library/Application Support/YouTube Grabber/tools/` on first launch and points
at them with `YTGRAB_TOOLS_DIR`; `youtube/lib/tools.js` looks there first, and
`YTGRAB_CONFIG` does the same for `config.json`. The bundle is ad-hoc signed and
not notarized: expect one right-click → Open on a Mac that did not build it.
