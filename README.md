<p align="center">
  <img src="https://bauhaus.cascadiacollections.workers.dev/api/today?format=jpeg" alt="Today's Bauhaus daily art" width="640">
</p>

# Bauhaus

[![Generate Daily Art](https://github.com/cascadiacollections/bauhaus/actions/workflows/generate.yml/badge.svg)](https://github.com/cascadiacollections/bauhaus/actions/workflows/generate.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Output: Source-dependent](https://img.shields.io/badge/Output-Source--dependent-yellow.svg)](#licensing)
[![Python 3.14](https://img.shields.io/badge/Python-3.14-3776ab.svg)](https://python.org)
[![uv](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/uv/main/assets/badge/v0.json)](https://github.com/astral-sh/uv)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/cascadiacollections/bauhaus/badge)](https://scorecard.dev/viewer/?uri=github.com/cascadiacollections/bauhaus)

Daily stylized art from public domain museum collections.

Fetches CC0 landscapes from the [Metropolitan Museum of Art](https://www.metmuseum.org/art/collection/search) and [Art Institute of Chicago](https://www.artic.edu/collection) — or landscape photos from [Unsplash](https://unsplash.com) — applies [AdaIN](https://arxiv.org/abs/1703.06868) neural style transfer with curated style references, and serves the results via a free Cloudflare Worker API.

Scheduled runs prefer the CC0 museum sources, so output is normally CC0 and no API key sits on the critical path. If both museums are unavailable, the scheduled emergency fallback may publish an Unsplash image instead; this requires `UNSPLASH_ACCESS_KEY`. Unsplash remains available for manual runs (`--source unsplash`, or the `source` input on the Generate workflow); its licence is permissive but not CC0. Check each image's `metadata.json` for its licence.

## Set as your wallpaper

A new landscape is generated every day overnight (4 AM UTC). Grab it and set it in one line:

**macOS**
```bash
curl -sfo /tmp/bauhaus.jpg https://bauhaus.cascadiacollections.workers.dev/api/today
osascript -e 'tell application "System Events" to tell every desktop to set picture to POSIX file "/tmp/bauhaus.jpg"'
```

**Windows** (PowerShell)
```powershell
Invoke-WebRequest https://bauhaus.cascadiacollections.workers.dev/api/today -OutFile "$env:TEMP\bauhaus.jpg"
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class W { [DllImport("user32.dll")] public static extern int SystemParametersInfo(int a,int b,string c,int d); }'
[W]::SystemParametersInfo(0x0014,0,"$env:TEMP\bauhaus.jpg",0x01)
```

**Linux (KDE Plasma)**
```bash
curl -sfo /tmp/bauhaus.jpg https://bauhaus.cascadiacollections.workers.dev/api/today
dbus-send --session --dest=org.kde.plasmashell --type=method_call /PlasmaShell org.kde.PlasmaShell.evaluateScript "string:
var d = desktops(); for (var i = 0; i < d.length; i++) { d[i].wallpaperPlugin = 'org.kde.image';
d[i].currentConfigGroup = ['Wallpaper','org.kde.image','General']; d[i].writeConfig('Image','file:///tmp/bauhaus.jpg'); }"
```

**Linux (GNOME)**
```bash
curl -sfo /tmp/bauhaus.jpg https://bauhaus.cascadiacollections.workers.dev/api/today
gsettings set org.gnome.desktop.background picture-uri "file:///tmp/bauhaus.jpg"
gsettings set org.gnome.desktop.background picture-uri-dark "file:///tmp/bauhaus.jpg"
```

Automate it with a cron job, Task Scheduler, or systemd timer to get fresh art on your desktop every morning.

## How it works

```
GitHub Actions (daily, 4 AM UTC / 8 PM PST, 9 PM PDT; retried at 10 AM UTC)
  1. Fetch CC0 landscape from Met/AIC (falling back to the other collection
     if one comes up empty; or a photo from Unsplash on demand)
  2. Pick curated style ref (Monet, Hokusai, Cezanne, Turner, ...)
  3. AdaIN style transfer (CPU, ~5s at native resolution)
  4. Score the result (heuristics + NIMA) and record it in the metadata
  5. Generate AVIF + WebP variants for smaller files and faster loads
  6. Publish original + stylized (JPEG/AVIF/WebP) + metadata as a GitHub
     release (tag art-YYYY-MM-DD): built as a draft, then published
     (immutable). Each day's release carries dates.json, the full date list
         |
  CF Worker API <-- GitHub release assets (edge-cached)
    GET /api/today      -> stylized image (AVIF/WebP/JPEG via content negotiation)
    GET /api/today.json -> metadata
    GET /api/:date      -> archive
    cron 11:30 UTC      -> commit new metadata + manifests to a Git history
```

Runs daily via GitHub Actions. Total cost: **$0/month**.

| Component | Monthly cost |
|-----------|-------------|
| GitHub Releases (art storage; R2 was turned off in November 2026) | $0 |
| Cloudflare Workers (100k req/day free) | $0 |
| Cloudflare Artifacts (10k ops + 1 GB/month included with Workers Paid) | $0 — about 8 ops a day, ~2 KB a day |
| GitHub Actions (public repo) | $0 |

## API

Base URL: `https://bauhaus.cascadiacollections.workers.dev`

| Endpoint | Returns |
|----------|---------|
| `GET /` | The day viewer: today's artwork as a web page, or any day with `?date=YYYY-MM-DD` (see [Day viewer](#day-viewer)) |
| `GET /api/today` | Today's stylized image (content-negotiated: AVIF → WebP → JPEG) |
| `GET /api/today.json` | Today's metadata (title, artist, source, license, variants) |
| `GET /api/today.manifest.json` | Variant manifest (srcset / responsive helper) |
| `GET /api/YYYY-MM-DD` | Stylized image for a specific date (content-negotiated) |
| `GET /api/YYYY-MM-DD/original` | Original unstylized image |
| `GET /api/YYYY-MM-DD.json` | Metadata for a specific date |
| `GET /api/YYYY-MM-DD.manifest.json` | Variant manifest for a specific date |
| `GET /api/YYYY-MM-DD.json.sig` | Detached PGP signature over that date's metadata JSON (404 when signing is off) |
| `GET /api/archive` | The dates that have published artwork, newest first (paginated) |
| `GET /api/feed.atom` | Atom feed of the newest 30 days, for feed readers |
| `GET /api/health` | Publish freshness for uptime monitoring — `200` when today's artwork is published, or before 12:00 UTC while yesterday's is still the newest; `503` otherwise |
| `POST /api/vitals` | Ingest Web Vitals RUM (Analytics Engine) |
| `POST /api/err` | Ingest JS error RUM (Analytics Engine) |

All `GET` endpoints also support `HEAD` — returns the same response headers (including `Content-Type`, `ETag`, and `Cache-Control`) with no body. This enables browser `<link rel="preload">` validation and CDN cache priming.

### Cache-Control

| Endpoint pattern | `Cache-Control` |
|-----------------|----------------|
| `/api/today*` | `public, max-age=300, s-maxage=3600, stale-while-revalidate=604800` — short browser TTL since "today" rolls over daily; the edge TTL stays below the 24h publish interval so a PoP cannot serve yesterday's artwork past the next run |
| `/api/archive` | Same as `/api/today*` — the index gains an entry every morning, so it cannot be immutable |
| `/` (day viewer) | `public, no-cache` with an `ETag`: stored, but revalidated on every view (a `304` from the date index alone), so a page reopened after days never shows old art. A `400`/`404`/`503` page is `no-store` |
| `/api/feed.atom` | `public, max-age=3600` with a strong `ETag` and `Last-Modified`; an `If-None-Match` request gets its `304` from the `dates.json` index alone (`If-Modified-Since` also reads the newest day's metadata, and is ignored unless it is an HTTP-date) |
| `/api/YYYY-MM-DD*` | `public, max-age=31536000, s-maxage=31536000, immutable` — safe because publishing is write-once: the repo uses GitHub immutable releases, so a published date can never be rewritten (`--overwrite` fails with an explanation). Each day is assembled as a draft and published as the last step; the check runs before the fetch, before the draft, and again just before publishing |

### Archive index

Every other date endpoint requires knowing the date already. `/api/archive`
answers which dates exist, so a gallery or a "random past day" consumer has
something to enumerate:

```bash
curl -s https://bauhaus.cascadiacollections.workers.dev/api/archive?limit=3
```

```json
{
  "dates": ["2026-08-30", "2026-08-29", "2026-08-28"],
  "count": 3,
  "total": 184,
  "oldest": "2026-03-01",
  "next": "/api/archive?limit=3&before=2026-08-28"
}
```

`oldest` is the first published day, on every page, so a date picker can be
bounded with one request instead of walking to the last page. It is absent
only when nothing has been published.

Every date in the response (`dates`, `oldest`, and the `before` in `next`) is
a real calendar day in strict `YYYY-MM-DD` form. The archive lists exactly the
days the date routes serve: a day with no artwork (a failed run publishes
nothing) is not listed, and every `/api/YYYY-MM-DD*` route answers a day the
archive does not list with a `404` before any storage lookup. Each listed
day's metadata carries that day as `published_date`.

| Query parameter | Values | Description |
|-----------------|--------|-------------|
| `limit` | 1–1000 (default 100) | Dates per page |
| `before` | `YYYY-MM-DD` | Return only dates earlier than this one |

Paging is by date rather than an opaque cursor: dates are immutable, so a
`next` link means the same thing tomorrow as it does today and can be
constructed by hand. `next` is absent on the last page. An invalid `limit` or
`before` is a `400` rather than a silently corrected page. A `truncated: true`
field, which should not occur for decades, means the listing hit its internal
round-trip cap and `total` counts only what was walked.

### Day viewer

`/` shows one day's artwork as a page: the image, its credit, the collection's
name, the license in words ("Public domain (CC0 1.0)"), and the style it
borrows. A date picker bounded to the archive and previous/next links move
between days; each day has a permalink, `/?date=YYYY-MM-DD`. It is the web
counterpart of the Android app's date picker, source names and license label.

The page has no JavaScript: the picker is a plain GET form, so it works in any
browser and with assistive technology that handles a native date input. Its
only inline resource is the stylesheet, allowed by hash in a
`Content-Security-Policy` that permits nothing else (`default-src 'none'`).

A date is checked against the archive index before any metadata is read, so a
day that was never published (`404`) or is not a date (`400`) costs no GitHub
request and gets an HTML page with the picker and links to the nearest days.
A published day's page is `public, no-cache`: its links and the picker's range
change as new days are published, so a browser checks it on every view. The
`ETag` is computed from the date index alone, so that check reads no metadata
and is usually a `304`. When storage cannot be reached the page is an HTML
`503` (`no-store`, `Retry-After: 60`) with a link to try the same day again,
not the API's JSON error.

### Git history

A daily cron in the Worker commits each newly published day's
`metadata.json`, `manifest.json` and (when signing is on) `metadata.json.sig`
to the `bauhaus-history` repo in Cloudflare Artifacts, under `YYYY/MM/DD/`.
Images stay in the GitHub releases. Clone it with any Git client and a repo token, then
`git log -p` shows exactly what was published and when. Each commit message
names the newest date it records, so a run only reads one log entry plus the
days after it, and a missed day is caught up by the next run (up to
`HISTORY_DAYS`, default 7, back). A day published after a later one was
recorded is listed on the commit's `Pending:` line and picked up by a later
run while it is inside that window. See `worker/src/history.ts`.

Fetch each date's metadata or image with the regular endpoints:

```bash
BASE=https://bauhaus.cascadiacollections.workers.dev
for date in $(curl -s "$BASE/api/archive?limit=5" | jq -r '.dates[]'); do
  curl -s "$BASE/api/$date.json" | jq -r '"\(.published_date)  \(.title) — \(.artist)"'
done
```

### Responsive image consumer snippet

Use the manifest endpoint or content-negotiation directly with a `<picture>` element for optimal LCP performance:

```html
<picture>
  <source type="image/avif" srcset="https://bauhaus.cascadiacollections.workers.dev/api/today">
  <source type="image/webp" srcset="https://bauhaus.cascadiacollections.workers.dev/api/today">
  <img
    src="https://bauhaus.cascadiacollections.workers.dev/api/today"
    alt="Daily stylized art"
    fetchpriority="high"
    loading="eager"
  >
</picture>
```

For preload hints in `<head>`:

```html
<link
  rel="preload"
  as="image"
  href="https://bauhaus.cascadiacollections.workers.dev/api/today"
  imagesrcset="https://bauhaus.cascadiacollections.workers.dev/api/today"
  type="image/avif"
>
```

### Image format negotiation

Image endpoints (`/api/today`, `/api/YYYY-MM-DD`) support automatic format selection.
The Worker inspects the `Accept` header and serves the best available pre-generated variant (AVIF → WebP → JPEG).
If the preferred format is missing, it falls back to JPEG.

| Query parameter | Values | Description |
|-----------------|--------|-------------|
| `format` | `auto` (default), `jpeg`, `avif`, `webp` | Explicit format override |
| `progressive` | `true` | Serve the progressive JPEG. If that variant is missing, serve the baseline JPEG — never AVIF or WebP |
| `strip` | `true` | Serve the EXIF-stripped JPEG. If that variant is missing, serve the baseline JPEG with EXIF, XMP, and IPTC removed. This is what makes `/api/:date/original?strip=true` privacy-safe: originals are not published with a pre-stripped file |

All image responses include a `Vary: Accept` header for correct caching.

The Worker uses `Accept` header content negotiation for the base image endpoints. If the client sends `Accept: image/avif`, the AVIF variant is returned (falling back to JPEG if unavailable). Quality values count: `image/avif;q=0` does not select AVIF, and the highest `q` wins. Equal `q` prefers AVIF, then WebP, then JPEG. An `Accept` of `*/*` (curl, the wallpaper one-liners) still gets JPEG. Use the `format` query parameter above to override negotiation explicitly; an unrecognised value is rejected with `400` rather than silently negotiated.

Published JPEGs embed only a title, artist, and copyright. Source EXIF — GPS, camera serial numbers, maker notes — is not copied into `original.jpg` or the stylized image. Orientation is applied to the pixels first, so dropping that tag does not display the photo sideways. `?strip=true` removes the attribution tags as well.

## Telemetry

Two first-party RUM endpoints persist to [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/). Only requests from allowed origins (configured via `ALLOWED_ORIGINS`) are accepted. The Beacon API is used on the client side — both endpoints only accept `POST`.

### `POST /api/vitals` — Web Vitals

Wire format:
```json
{
  "name": "LCP",
  "value": 1234.5,
  "id": "v3-1234567890-1234",
  "rating": "good",
  "navigationType": "navigate",
  "url": "https://kevintcoughlin.com/"
}
```

`name` accepts `LCP`, `INP`, `CLS`, `FCP`, or `TTFB`. `rating` is `good`, `needs-improvement`, or `poor`. Persisted to the `web_vitals` Analytics Engine dataset.

### `POST /api/err` — JS Errors

Wire format:
```json
{
  "message": "Uncaught TypeError: ...",
  "source": "https://kevintcoughlin.com/bauhaus.js",
  "lineno": 42,
  "colno": 7,
  "stack": "..."
}
```

`stack` is optional and truncated to 1 KB by the client before sending. Persisted to the `web_errors` Analytics Engine dataset.

### Behavior

| Condition | Response |
|-----------|----------|
| Allowed origin, valid body | `204 No Content` |
| Disallowed or missing `Origin` | `403 Forbidden` |
| Non-POST method | `405 Method Not Allowed`, with `Allow: POST, OPTIONS` |
| Body > 4 KB | `413 Payload Too Large` |
| `OPTIONS` preflight (allowed origin) | `204` with CORS headers |

CORS response includes `Access-Control-Allow-Origin: <echoed>`, `Access-Control-Allow-Methods: POST`, `Access-Control-Allow-Headers: content-type`. Every telemetry response carries `Vary: Origin`.

Fields are cut to fit Analytics Engine's limits rather than refused: the page host (the index) to 96 bytes, `name`, `rating`, `navigationType` and the host blob to 256 bytes, and `message`, `source` and the path to 4 KB. Past those limits `writeDataPoint()` throws.

Query stored data via the Cloudflare dashboard SQL editor or:
```bash
wrangler analytics-engine sql 'SELECT * FROM web_vitals LIMIT 10'
wrangler analytics-engine sql 'SELECT * FROM web_errors LIMIT 10'
```

## Local development

Requires [mise](https://mise.jdx.dev) (or manually install [uv](https://github.com/astral-sh/uv), Python 3.14+, [Node.js 24+](https://nodejs.org), and [just](https://github.com/casey/just)).

For a ready-to-use dev environment, open this repo in VS Code and choose "Reopen in Container" — the included `.devcontainer/` setup provisions Node, Python 3.14, uv, and just.

### Python 3.15 compatibility

Python 3.14 remains the supported generation runtime. CI probes Python 3.15 on
Linux and macOS ARM64 using the checked-in lockfile, published wheels only,
import checks, and the full generation test suite. These experimental jobs are
non-blocking: a green overall CI run does not establish Python 3.15 support.
Each job's summary reports interpreter/tool availability, installation, import,
and test outcomes. Failed probes produce a warning and retain their failure logs;
missing PyTorch/torchvision wheels are reported as installation failures. A green
compatibility-report job means the report completed, not that its probes passed.

Before promoting 3.15, require both compatibility jobs to pass and compare a
full dry-run generation against 3.14 on the deployment platforms, including
output quality, total runtime, style-transfer runtime, and peak memory. Update
the Docker, mise, generation workflow, and tool target pins together only after
that validation.

### Development commands

```bash
# Install dependencies
just setup

# Download AdaIN + NIMA model weights (~107 MB)
just download-models

# Re-fetch the curated CC0 style references (already checked in)
just download-styles

# Run tests
just test

# Generate locally (nothing published)
just generate

# Generate benchmark metrics for parity tracking
just benchmark-generate --max-size 1536

# Enforce local benchmark thresholds
just benchmark-gate

# Options (extra args forwarded to src/main.py)
just generate --source met        # Metropolitan Museum (default)
just generate --source artic      # Art Institute of Chicago
just generate --source unsplash   # Unsplash — needs UNSPLASH_ACCESS_KEY
just generate --alpha 0.5         # subtle style (0.0-1.0)
just generate --any-subject       # disable landscape filter
just generate --max-size 1536     # higher processing resolution
just generate --no-score          # skip NIMA scoring (heuristics still run)
just generate --overwrite         # no-op guard: published dates are immutable
just generate --skip-if-published # exit 0 instead of failing if the date exists

# List all available recipes
just
```

### Docker / Podman

```bash
just docker-build
just docker-run

# Podman-compatible equivalents
podman build -t bauhaus .
podman run --rm -v "$PWD/output:/app/output" --env-file .env bauhaus --dry-run
```

Use a rootless Podman setup and a writable bind mount for `output/` if you want to keep generated files on the host.

`docker-build`/`docker-run` (aliased as `container-build`/`container-run`) use
Apple's [`container`](https://github.com/apple/container) CLI on macOS and
`docker` elsewhere; set `CONTAINER_ENGINE` to override. On macOS this is a
`--dry-run` convenience only: the image carries roughly 5 GB of CUDA wheels and
there is no NVIDIA GPU inside a `container` VM, so real generation belongs on a
Linux/CUDA host.

### Worker

```bash
mise install          # provision Python, Node, uv, just
just setup-all        # install project deps (uv sync + npm ci)
just worker-dev       # start local dev server
just worker-check     # typecheck
just worker-test      # run the Worker tests
```

### Fuzz testing

Everything that handles input the project does not control — museum and
Unsplash API records, downloaded images and their EXIF, GitHub's answers while
a release is being published, and on the Worker side request URLs and headers,
JPEG bytes, release manifests, stored metadata and the Git remote's replies —
has property tests alongside the example tests: `tests/test_fuzz_*.py`
([Hypothesis](https://hypothesis.readthedocs.io)) and `worker/test/fuzz/`
([fast-check](https://fast-check.dev)). No test touches the network.

`just test` and `just worker-test` (and so CI) run them with a small, fixed set of
examples: the same ones on every machine, so a failure reproduces. To go
looking for new failures, raise the budget and randomise:

```bash
just fuzz             # Python: 5000 random examples per property
just fuzz 50000 -x    # a bigger budget; extra arguments go to pytest
just worker-fuzz      # Worker: 20000 runs per property from a random seed
```

| Variable | Default | Meaning |
|---|---|---|
| `HYPOTHESIS_PROFILE` | `quick` | `quick`: at most 100 derandomised examples per property. `fuzz`: random examples, failures saved in `.hypothesis/` and replayed first |
| `HYPOTHESIS_MAX_EXAMPLES` | `5000` | Examples per property under the `fuzz` profile (slower properties take a fixed fraction) |
| `FUZZ_RUNS` | `200` | Worker: runs per property, likewise scaled (`npm run fuzz` uses 20000) |
| `FUZZ_SEED` | fixed | Worker: `random`, or the seed a failure report printed, to replay it |

The [Fuzz workflow](.github/workflows/fuzz.yml) does the long run weekly and on
demand. A failure prints the minimised input; fix the bug and pin that input
as an ordinary test next to the others.

## Configuration

| Variable | Description |
|----------|-------------|
| `GITHUB_TOKEN` | Token with `contents: write` on the repo, used to publish each day as a GitHub release (`GH_TOKEN` also works). The workflow passes its own `GITHUB_TOKEN`. |
| `BAUHAUS_REPO` | Repository to publish releases to (default: `GITHUB_REPOSITORY`, else `cascadiacollections/bauhaus`) |
| `STYLE_MODE` | `curated` (rotate shipped styles) or `random` (fetch second CC0 painting) |
| `UNSPLASH_ACCESS_KEY` | Unsplash API access key. Needed for `--source unsplash` and for the scheduled emergency fallback when both CC0 museum sources fail; the CC0 museum sources require no credentials. |
| `LANDSCAPES_ONLY` | `true` (default) bias toward landscapes/seascapes, `false` for any subject |
| `MEMORY_PROFILE` | `balanced` (default) or `low-memory`. `low-memory` caps `MAX_SIZE` at 1024 and disables variant generation by default to fit constrained CPU/RAM runners. |
| `GENERATE_VARIANTS` | Generate AVIF and WebP variants alongside JPEG (default: `true`, or `false` in `low-memory`) |
| `MAX_SIZE` | Max processing resolution in pixels (default: `1280`). Lower values are better for the current CPU-only/free-tier runner; `low-memory` caps this at `1024`. |
| `METRICS_OUT` | Write run timing/resource metrics JSON to this path (also `--metrics-out`). Used by the benchmark workflow. |
| `METRICS_LABEL` | Optional label recorded in the metrics JSON to annotate benchmark runs (also `--metrics-label`). |
| `NTFY_TOPIC` | [ntfy.sh](https://ntfy.sh) topic for success/failure notifications. Set as a repository secret; notification steps are skipped when unset. |

On/off settings (`LANDSCAPES_ONLY`, `GENERATE_VARIANTS`, `ALLOW_UNSPLASH_FALLBACK`)
accept `true`/`false`, `yes`/`no`, `on`/`off` or `1`/`0`. These three, `STYLE_MODE`
and `MEMORY_PROFILE` use their default when blank; any other value stops the run
with an error before anything is fetched.

### Secrets and deployment hygiene

- Keep secrets in GitHub Actions secrets / local `.env` files only; never print them in logs.
- The production workflow uses `GITHUB_TOKEN` and `UNSPLASH_ACCESS_KEY` from secret storage, not hard-coded values.
- For local Podman runs, pass env vars via `--env-file .env` or a secret manager rather than embedding them in shell history.

### Metadata signing (PGP)

Each day's `metadata/<date>.json` can be published alongside a detached
signature at `metadata/<date>.json.sig`, letting consumers verify the metadata
came from this pipeline. **Signing is currently dormant** — the workflow skips
the `Import GPG key` step whenever `GPG_PRIVATE_KEY` is unset, and
`sign_metadata()` returns `None` rather than failing, so runs succeed silently
without a signature.

To turn it on, set `GPG_PRIVATE_KEY` as a repository secret. The other two depend on the key:

| Secret | What it is |
|--------|-----------|
| `GPG_PRIVATE_KEY` | ASCII-armoured private key. Gates the workflow's import step, and on its own is enough to enable signing. |
| `GPG_KEY_ID` | Fingerprint or key ID, passed to `gpg --local-user`. Optional when the imported key is the only secret key present. |
| `GPG_PASSPHRASE` | Passphrase, if the key has one. Omit for a passphrase-less key. |

The signature covers the canonical JSON bytes that are uploaded, byte for byte.

A signing problem never stops the daily run. If the key cannot be imported or
used, that day is published unsigned and the workflow run carries a warning
annotation. Published days are immutable, so an unsigned day stays unsigned, as
do all the days from before signing was turned on.

Verify a published day, with the public key already imported (`gpg --import`):

```bash
BASE=https://bauhaus.cascadiacollections.workers.dev
curl -sf "$BASE/api/2026-01-02.json"     -o metadata.json
curl -sf "$BASE/api/2026-01-02.json.sig" -o metadata.json.sig
gpg --verify metadata.json.sig metadata.json
```

Generating and exporting a signing key (the name and email become public with
the public key):

```bash
# Create a signing-only key that never expires. gpg asks for a passphrase;
# if you set one, it is GPG_PASSPHRASE.
gpg --quick-generate-key "Bauhaus <you@example.com>" ed25519 sign never

# The 40-character line under "sec" is the fingerprint → GPG_KEY_ID
gpg --list-secret-keys

# Private key → GPG_PRIVATE_KEY, the whole armoured block
gpg --armor --export-secret-keys <FINGERPRINT> | gh secret set GPG_PRIVATE_KEY

# Public key — publish this so consumers can verify
gpg --armor --export <FINGERPRINT>
```

The signature covers the metadata JSON only, not the image bytes.

## Aesthetic scoring

Every published image is scored and the result is recorded under `aesthetic` in
that date's metadata JSON. Two independent signals are stored side by side:

```json
"aesthetic": {
  "score": 7.57,
  "sharpness": 3312.24,
  "colorfulness": 42.2,
  "contrast": 47.67,
  "method": "heuristic-v1+nima-mobilenet-v1",
  "nima_mean": 5.267,
  "nima_std": 1.601
}
```

| Field | Meaning |
|-------|---------|
| `score` | 0–10 heuristic signal combining sharpness, colorfulness, and contrast. Cheap, and good at catching degenerate output (flat, blurred, washed out) |
| `sharpness`, `colorfulness`, `contrast` | The raw heuristic components, in their own units |
| `nima_mean` | [NIMA](https://arxiv.org/abs/1709.05424) aesthetic score on the 1–10 AVA scale, from a MobileNet-v1 model trained on human ratings |
| `nima_std` | Spread of NIMA's predicted rating distribution — a confidence signal, not a quality one |
| `method` | Which scorers ran: `heuristic-v1`, or `heuristic-v1+nima-mobilenet-v1` when NIMA was included |

The two are deliberately not merged. `score` keeps the same meaning in every
record ever published, and NIMA is a learned judgement rather than a
measurement — treat `nima_mean` as arbitrary units useful for *ranking*
bauhaus's own outputs against each other, not as an absolute verdict. NIMA was
trained on photographs, so stylized artwork sits outside its training
distribution; it still reliably ranks blur, mud, and lost detail below a clean
result.

Scoring adds roughly 0.5 s to a run (weights load, then ~60 ms of inference)
and never fails it: if the model is missing or errors, the run logs a warning
and publishes with the heuristics alone. Pass `--no-score` to skip NIMA
entirely.

The weights are the MIT-licensed MobileNet-v1 NIMA model from
[titu1994/neural-image-assessment](https://github.com/titu1994/neural-image-assessment)
(0.0804 EMD on the AVA validation split), published in Keras format.
`models/download_models.py` fetches them under a pinned SHA-256 and converts
them once into `models/weights/nima_mobilenet.npz`, so generation needs only
torch and numpy. The PyTorch port matches the original Keras graph to within
float32 rounding (2.4e-07 max absolute difference on the output distribution).

## Style references

10 curated CC0 paintings shipped in `styles/`, spanning Impressionism, Post-Impressionism, Japonisme, and Pointillism:

Monet, Hokusai, Cezanne, Turner, Hiroshige, Seurat, Degas, Klimt, Van Gogh, Gauguin

## Licensing

| Component | License |
|-----------|---------|
| Code | MIT |
| Input art (Unsplash) | [Unsplash License](https://unsplash.com/license) (allows derivatives and commercial use) |
| Input art (Met/AIC) | CC0: only records whose own `isPublicDomain` (Met) or `is_public_domain` (AIC) is `true`. Neither API's search filter is relied on: the Met's v1.1 search ignores `isPublicDomain`, and AIC's plain listing ignored `is_public_domain` |
| Style references | CC0 (same museum sources) |
| AdaIN model | MIT ([naoto0804/pytorch-AdaIN](https://github.com/naoto0804/pytorch-AdaIN)) |
| NIMA scoring model | MIT ([titu1994/neural-image-assessment](https://github.com/titu1994/neural-image-assessment)) |
| VGG-19 encoder | BSD-like (torchvision) |
| **Output images** | **CC0-1.0** for scheduled runs when a museum source succeeds. If both museums fail, the scheduled emergency fallback publishes an image under the Unsplash License instead; runs explicitly pointed at Unsplash carry that license too. Check each image's `metadata.json` to verify which license applies. |
