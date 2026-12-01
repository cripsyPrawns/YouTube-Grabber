# YouTube Grabber

Save a YouTube video at **the exact quality the upload has** — 4K if it was
uploaded in 4K — together with its audio and its thumbnail. Free, no account, no
ads, no upload of anything anywhere: it runs on your own computer.

Works on **macOS, Windows and Linux**.

<img src="assets/AppIcon.png" width="120" alt="the app icon">

---

## Get it running

You need one thing installed first: **Node.js 20 or newer**, from
<https://nodejs.org> (pick the "LTS" button, click through the installer). That
is the only prerequisite; yt-dlp and ffmpeg — the two programs that do the actual
downloading — are fetched for your OS on first run.

### macOS

1. Click the green **Code** button at the top of this page → **Download ZIP**.
2. Double-click the downloaded file to unzip it.
3. Inside the folder, double-click **`Start YouTube Grabber.command`**.

A Terminal window opens, the app starts, and your browser opens on it. Leave the
Terminal window open while you use it; closing it (or `Ctrl-C`) stops the app.

If macOS says *"Start YouTube Grabber.command cannot be opened because it is from
an unidentified developer"*, right-click the file → **Open** → **Open** again.
That warning is about this download, not about anything the app does.

### Windows

1. **Code** → **Download ZIP**, then right-click the ZIP → **Extract All**.
2. In the extracted folder, double-click **`Start YouTube Grabber.bat`**.

A console window opens and your browser opens on the app. Keep the console
window open while you use it.

If Windows shows *"Windows protected your PC"*, click **More info** →
**Run anyway**.

### Linux

1. Download and unzip the repo.
2. In a terminal, in that folder:

   ```sh
   chmod +x "Start YouTube Grabber.sh"
   ./Start YouTube Grabber.sh
   ```

   Some file managers will also run it on double-click once it is executable.

### The Mac app (no Terminal at all)

The [Releases page](../../releases) always has a current Mac app, built by CI.
There are two, one per chip — pick the one for your Mac:

| Your Mac | Download |
| --- | --- |
| Apple Silicon (M1, M2, M3, M4 — anything from late 2020 on) | `YouTube-Grabber-macOS-arm64.zip` |
| Intel (2019 and older) | `YouTube-Grabber-macOS-x64.zip` |

Not sure which?  → **About This Mac** in the Apple menu: *Chip* with an M
means arm64, *Processor* with Intel means x64.

Unzip it, drag **YouTube Grabber** to your Applications folder, and open it. It is
self-contained — Node, yt-dlp and ffmpeg are all inside it — so nothing has to be
installed.

It is **not signed or notarized** by Apple (that needs a paid Apple Developer
account), so the first launch needs one right-click → **Open** → **Open**, or:

```sh
xattr -dr com.apple.quarantine "/Applications/YouTube Grabber.app"
```

Files it downloads go to `~/Downloads/YouTube`. The app keeps its own copy of
yt-dlp and ffmpeg in `~/Library/Application Support/YouTube Grabber/`.

---

## Use it

1. Paste a YouTube link into the box at the top and press **Look up**.
2. Pick what you want:
   - **Video + audio** — the best video stream YouTube serves, muxed with the best
     audio into one `.mp4`. Choose a height (2160p, 1440p, 1080p60…) or leave it on
     *Highest*.
   - **Audio only** — `.m4a` (the original AAC track, copied), `.mp3` at 320 kbps,
     or Opus.
   - **Thumbnail** — the largest JPEG YouTube serves.
3. Press **Download**. The file lands in `~/Downloads/YouTube` (Windows:
   `C:\Users\you\Downloads\YouTube`).

Nothing above 720p exists as a single file on YouTube: at those resolutions the
video and the audio are two separate streams, which is why ffmpeg is bundled. It
**copies** both streams into one file — no re-encode, no quality lost. The only
lossy options in the app are MP3 and JPEG, and they are labelled as such.

Extras on the video mode: *also save an MP3*, *save the thumbnail*, *grab the
whole playlist*.

## About this site

The page is served by a small Node server that only listens on `127.0.0.1`, so
nothing is exposed to your network and nothing is sent to a server of ours —
there is no server of ours. The only traffic is to YouTube, plus yt-dlp's
occasional version check. There is no account, no telemetry and no tracking
pixel, because there is nowhere for them to go.

The **Buy me a milk** buttons are the tip jar. Point them at your own page
without editing any code: open **About this site → Point this at your own page**,
paste your link, and it is remembered in `youtube/config.json` for next time.

License: MIT. Built with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and ffmpeg.

---

## Command line, if you like that sort of thing

```sh
npm run yt                    # start the app, open the browser
npm run yt -- --port 8080     # a different port
npm run yt -- --dir ~/Movies  # a different output folder
npm run yt:setup              # (re)download yt-dlp and ffmpeg for this OS
```

---

## The other two tools in this repo

This project also contains **IdleCache**, a parallel download accelerator with an
idle-time prefetch queue, and **Lumen Enhance**, a local video enhancer with a
before/after view — see [enhance/README.md](enhance/README.md).

### First, the part that does not work

> "Collect internet while you are browsing and spend it later, so a 10 GB download finishes in a second."

That is not possible, and no amount of software makes it possible. Bandwidth is a **rate**, not a quantity you can hoard. When your link sits idle, the capacity is not banked anywhere — it is simply never used, and it is gone.

There is also a hard ceiling: your download cannot exceed the speed of your connection. A 10 GB file over a 100 Mbps line takes **at least** 800 seconds. No architecture beats that.

So what *does* help, and what this project does:

**1. One connection is slower than your line.** Servers throttle each individual connection, and a single TCP stream spends most of its life waiting for acknowledgements. Splitting a file into byte ranges and pulling them over 8 connections in parallel routinely gets 2–10x on the same link. This is exactly what `aria2c`, `axel`, and IDM do.

**2. Bytes you will want later can genuinely be stored.** You cannot store bandwidth, but you can store *content*. If you know you will want a file, downloading it now while the link is quiet means it is instant later — not because you "spent saved internet", but because the bytes are already on your disk.

That is the honest version of the idea: **parallelism now, prefetch while idle.**

---

### Install

```sh
cd IdleCache
npm link          # puts `idlecache` on your PATH
```

Or run it without installing:

```sh
node bin/idlecache.js --help
```

No idea what any of this means yet? Run `npm run demo` first — see
[How to test it](#how-to-test-it).

---

### Use it: faster downloads

```sh
idlecache fetch https://example.com/big-video.mp4
idlecache fetch https://example.com/big-video.mp4 -c 16 -o ~/Movies
```

```
[############################] 100.0%  10.0 GB/10.0 GB  48.2 MB/s
/Users/you/Downloads/idlecache/big-video.mp4  (10.0 GB)
```

- `-c N` sets how many connections to open (default 8). On a fast line, 16 often helps; past ~16 the server usually becomes the bottleneck.
- Downloads resume. Kill it with Ctrl-C, run the same command again, and it continues from the byte it stopped at. The state lives in `<file>.idlecache.json` and the partial data in `<file>.partN`.
- If the server ignores `Range` headers, it falls back to a single stream automatically.
- A failed range retries with backoff three times before giving up.

### Use it: prefetch while idle

Queue things up whenever you think of them:

```sh
idlecache queue add https://example.com/big-video.mp4
idlecache queue add https://example.com/course.zip -o ~/Downloads/courses
idlecache queue list
```

Then leave the daemon running. It samples your link every couple of seconds and starts the next queued job only when throughput drops below a threshold:

```sh
idlecache daemon --idle-mbps 2
```

```
idlecache: en0, starting jobs while the link is below 2 Mbps (sampled every 2s)
start  #1: https://example.com/big-video.mp4  (link at 0.31 Mbps)
done   #1: /Users/you/Downloads/idlecache/big-video.mp4 (10.0 GB)
```

Run it under `launchd` or `nohup` if you want it to persist.

### See how busy your link is

```sh
idlecache meter
```

```
     1.2 MB/s      9.83 Mbps
```

Useful for picking `--idle-mbps`, and for confirming the daemon's idea of "idle" matches yours.

---

### How it works

```
bin/idlecache.js     entry point
lib/platform.js      what differs between macOS, Windows and Linux, in one place
src/downloader.js    probe → split into ranges → fetch in parallel → join; resume via .partN
src/monitor.js       netstat -ibn (macOS) / /proc/net/dev (Linux) / PowerShell (Windows) → live byte rate
src/store.js         JSON queue, atomic writes (temp file + rename)
src/cli.js           argument parsing, fetch / queue / daemon / meter
youtube/             YouTube Grabber — the video app
enhance/             Lumen Enhance — the video enhancer
scripts/             demo, icon drawing, Mac .app build
```

`fetchFile` asks the server for one byte (`Range: bytes=0-0`) to learn the file size and whether ranges are supported. It then carves the file into N contiguous byte ranges and fetches them concurrently with `fetch`, each appending to its own `.partN` file. Ranges are persisted to `<file>.idlecache.json` so a resume uses the *same* boundaries the first attempt used — otherwise the partial bytes would land at the wrong offsets. When every part finishes, they are concatenated in order and the scratch files removed.

`LinkMeter` reads cumulative interface counters and differences consecutive samples. The daemon uses that number to decide whether a job may start.

### Things it deliberately does not do

- **Throttle a running job.** Once a prefetch starts, it runs to completion; the daemon only gates *starting*. Pausing and resuming per-worker would need per-chunk scheduling and is more machinery than this needs.
- **Predict your browsing.** A proxy that watches your traffic and guesses what to prefetch is possible, but it needs a CA certificate installed system-wide, it caches content you may never open, and it is a large privacy surface. The explicit queue is the honest 90%.
- **Saturate multiple links.** If you have two Wi-Fi networks or Wi-Fi plus Ethernet, multipath TCP (`mptcp`) is what you want — it is a kernel feature, not an application one.

### How to test it

There are three levels. Do them in order.

#### 1. Watch it work, in one command

```sh
npm run demo
```

This needs no internet and leaves nothing behind. It starts a fake web server
on your own machine with a 3 MB file on it, and that server deliberately gives
each connection only 1 MB/s — the same cap many real servers apply. Then it:

1. downloads the file over **one** connection (~3 s),
2. downloads it again over **eight** connections at once (~0.5 s),
3. checks both files are byte-for-byte identical,
4. queues a file and lets the daemon fetch it on its own.

You should see roughly a 7x gap between steps 1 and 2. That gap is the whole
idea. If both steps take the same time, the parallel part is not working.

#### 2. Run the automated checks

```sh
npm test
```

Every check is in [test/](test). Each one starts a real HTTP server inside the
test and downloads from it:

| check | what it proves |
| --- | --- |
| `splitRanges` (3 checks) | the file is cut into pieces that cover every byte exactly once, in order, with no gaps or overlaps |
| parallel reassembly | an 8-connection download comes back byte-for-byte, and 8 separate ranged requests really were made |
| no range support | against a server that refuses to split, it falls back to one stream and still gets the right bytes |
| torn download | with 100,000 bytes already on disk, it asks only for the rest instead of starting over |
| queue (3 checks) | the queue survives a restart, keeps its order, and reset / clear behave |

GitHub runs the same suite on macOS, Windows and Linux — see
[.github/workflows/ci.yml](.github/workflows/ci.yml).

#### 3. Try it on a real file

```sh
node bin/idlecache.js fetch <a real link to a large file>
node bin/idlecache.js meter
```

Compare `-c 1` against `-c 16` on the same link. If they are the same speed,
that server was already giving you everything in one stream — nothing to gain
there, and it is not a bug.

#### Troubleshooting

- **`idlecache: command not found`** — you skipped `npm link`. Use
  `node bin/idlecache.js ...` instead.
- **`cannot read counters for en0`** — `meter` and the idle detection rely on
  `netstat` (macOS), `/proc/net/dev` (Linux) or PowerShell (Windows). Set the
  interface with `-i en1` (check `ifconfig` or `ip link` for the name), or the
  daemon will simply start jobs as soon as they are queued.
- **Downloads land in `~/Downloads/idlecache`** — that is the default. `-o`
  overrides it.

---

## Building the Mac app yourself

```sh
node youtube/setup.js            # fetch yt-dlp and ffmpeg for this machine
node scripts/make-icon.mjs       # draw assets/AppIcon.icns
node scripts/build-mac-app.mjs   # → dist/YouTube Grabber.app + a zip per chip
```

`--arch arm64` or `--arch x64` builds one chip instead of both; that is how the
two release downloads are made. The builder also runs on Linux, which is why the
release workflow on `.github/workflows/release.yml` does not need a macOS runner
— the scarce ones on GitHub's free tier. Every push to main refreshes the
downloads on the Releases page.

## Credits and legal

The app is a thin, honest front end over two excellent tools:
[yt-dlp](https://github.com/yt-dlp/yt-dlp) (the downloader) and
[ffmpeg](https://ffmpeg.org) (the muxer). Both are downloaded for your platform
at install time; the ffmpeg builds come from
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static).

Download only what you have the right to download. This is a personal tool, not a
way around paywalls, DRM or a creator's terms. If a video cannot be fetched
without signing in, the app says so rather than pretending otherwise.
