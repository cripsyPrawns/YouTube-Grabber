# Lumen Enhance

A local video enhancer with the two things Topaz Video AI is bought for, plus
something it does not have: **the original and the enhanced version on the same
screen, at the same moment, with a divider you drag between them.**

```sh
npm run enhance          # http://127.0.0.1:7979
```

Nothing leaves your Mac. Every render is one `ffmpeg` process, and the same
ffmpeg the YouTube Grabber already ships with is used if it is there.

---

## What it actually does

| control | what happens | ffmpeg |
| --- | --- | --- |
| **Upscale 1–4×** | resamples with Lanczos, the sharpest scaler ffmpeg has | `scale=…:flags=lanczos` |
| **Frame boost 30/60/120** | synthesises new in-between frames from motion | `minterpolate` |
| **Motion estimation** | `mci` estimates real motion (slow, best), `blend` cross-fades (fast), `dup` repeats | `mi_mode=mci / blend / dup` |
| **Denoise** | removes grain *before* scaling, so noise is not magnified | `hqdn3d`, then `nlmeans` at the top setting |
| **Sharpen** | unsharp mask plus contrast-adaptive sharpening *after* scaling | `unsharp`, `cas` |
| **Encode quality** | CRF 23 / 18 / 14 with matching x264 presets | `libx264` |

Pipeline order is deliberate: denoise at source size (cheap, and stops the
upscaler magnifying grain), scale, sharpen where the new edges now exist,
interpolate last because motion estimation wants clean input.

## The before / after view

Three modes, all on one screen, both clips frame-locked by a `requestAnimationFrame`
loop so they cannot drift apart:

- **Wipe** — the enhanced clip is clipped to a divider you drag left and right.
- **Side by side** — two panes, each showing its own version.
- **Hold to compare** — full-size enhanced picture; hold to see the original.

Both clips are shown at the same box size, so what you are judging is the
picture, not the pixel count. Sound follows one track only, with a mute button.

## Accounts and subscriptions

Plans differ in what the renderer can do, not in an artificial lock:

| plan | upscale | motion | minutes a month | price |
| --- | --- | --- | --- | --- |
| Free | 2×, 1080p cap | blend only | 5 | $0 |
| Pro | 4×, 4K cap | mci, blend, dup | 120 | $19 |
| Studio | 4×, 4K cap | mci, blend, dup | 600 | $49 |

A render that is cancelled or fails refunds its minutes. Settings above the plan
are lowered with a visible note rather than refused, and the buttons the plan
does not allow are struck through before you press anything.

- **Demo account** on first run: `demo@enhance.local` / `demo1234`, Studio plan.
- **Sign up** makes a free account; nothing is emailed and no confirmation step
  exists, because this is a single-machine app.
- Passwords are scrypt-hashed, sessions are 30-day httpOnly cookies, and
  `enhance/data/secret` is the HMAC key used to sign licence keys — it is
  gitignored and never leaves the machine.

### Licence keys

A key is `ENH-<PLAN>-<YYYYMMDD>-<16 hex HMAC>`. Mint one by hand:

```sh
node enhance/mint.js --plan pro --days 30
```

or over HTTP, with the server started as `ENHANCE_ADMIN_KEY=… npm run enhance`:

```sh
curl -X POST localhost:7979/api/admin/licence \
  -H 'x-admin-key: …' -H 'content-type: application/json' \
  -d '{"plan":"pro","days":30}'
```

Keys are signed with *this* installation's secret, so a key minted on someone
else's copy will not work here. Redeem a key in the app under Account → Licence key.

### Taking payments

`POST /api/webhook/stripe` accepts a Stripe `checkout.session.completed` event
and issues the matching licence to the account whose email is on the session. It
verifies the `Stripe-Signature` header (HMAC-SHA256 over `timestamp.body`) when
`STRIPE_WEBHOOK_SECRET` is set. **This path has not been tested against Stripe** —
there is no network here — so treat it as the wiring, not the finished
integration: check it against `stripe listen` before you charge anyone.

## Every route

| route | what it does |
| --- | --- |
| `GET /api/health` | ffmpeg path, version, plans |
| `GET /api/me` | the signed-in account, plan and minutes left |
| `POST /api/auth/signup` · `login` · `demo` · `logout` | sessions |
| `GET /api/plans` | the three plans |
| `POST /api/licence` | redeem a key |
| `POST /api/admin/licence` | mint a key (needs `ENHANCE_ADMIN_KEY`) |
| `POST /api/webhook/stripe` | payment → licence |
| `GET /api/sources` | uploads and the sample |
| `POST /api/sources/upload?name=…` | raw file body, streamed to disk |
| `POST /api/sources/sample` | builds a test clip with ffmpeg |
| `GET /api/media/<file>` | video with **HTTP range** support, for scrubbing |
| `GET/POST /api/jobs` | list, or start a render |
| `GET/DELETE /api/jobs/:id` | one render, or forget it |
| `POST /api/jobs/:id/cancel` · `reveal` | stop it, or show it in Finder |
| `GET /api/media/<file>?download=1` | the file as a download (works when Finder cannot open) |

## Layout

```
enhance/server.js          routes, uploads, range-served video, Stripe webhook
enhance/lib/pipeline.js    settings → filter chain → ffmpeg args; probe parsing
enhance/lib/jobs.js        the render queue: one at a time, progress, persistence
enhance/lib/accounts.js    users, sessions, plans, quotas, signed licence keys
enhance/public/            the page: index.html, styles.css, app.js
enhance/mint.js            make a licence key by hand
enhance/data/              uploads, renders, accounts, jobs — gitignored
```

## Tests

```sh
node --test enhance/test/*.test.js
```

17 checks: settings clamping, plan capping, output sizing (even numbers, 4K cap),
filter order, audio handling, phone clips that report rotation, licence signing,
expiry, cross-installation keys, quota charge and refund, and sessions surviving
a restart.

## What this is not

- **No neural models.** Everything here is classical signal processing: Lanczos,
  motion-compensated interpolation, non-local means, unsharp masks. Real AI
  upscalers (Real-ESRGAN, SwinIR and friends) genuinely reconstruct detail this
  cannot invent, and they are the honest way to beat Topaz. They are also
  hundreds of megabytes of weights, usually licensed for non-commercial use, and
  slow on a CPU. Adding one is a real project, not a dependency.
- **Not a Topaz replacement on hard footage.** For 480p-to-4K on real video, a
  trained model wins. For moiré, grain, soft edges and stutter on decent footage,
  this is a match, and it renders on any Mac.
- **No batch queue across accounts.** One render at a time per server, because
  ffmpeg already saturates the CPU.
