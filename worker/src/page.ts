/**
 * The day viewer — GET|HEAD / and /?date=YYYY-MM-DD.
 *
 * Until this page the Worker's own address answered with a JSON 404, and the
 * only way to look at a past day was to type `/api/YYYY-MM-DD` and read its
 * metadata JSON by hand. This renders one day as a page: the image, the
 * credit, the collection's name, the license in words, and a date picker
 * bounded to the archive with links to the days either side. It is the web
 * counterpart of bauhaus-android's bounded date picker, source names and
 * license label (bauhaus-android#207).
 *
 * No script: the picker is a plain GET form, so it works without JavaScript
 * and with every assistive technology that handles a native date input. The
 * only inline resource is the stylesheet, allowed by its hash in the CSP.
 *
 * Everything here is pure; the route in index.ts does the storage reads.
 */

import {
  artworkAlt,
  clean,
  escapeHtml,
  FEED_TITLE,
  safeUrl,
  sourceLabel,
  stylizedSize,
  type FeedMetadata,
} from "./feed";

/**
 * Bumped whenever the rendered markup changes, so the page ETag (computed from
 * the date list alone, before any metadata is read) changes with it.
 */
export const PAGE_VERSION = "2";

/** Display names for the SPDX ids the pipeline writes. Others are shown as they are. */
const LICENSE_NAMES: Record<string, string> = {
  "CC0-1.0": "Public domain (CC0 1.0)",
};

/** The license as words: "Public domain (CC0 1.0)" for CC0-1.0, else the value itself. */
export function licenseLabel(license: string): string {
  return Object.hasOwn(LICENSE_NAMES, license) ? LICENSE_NAMES[license] : license;
}

/** Where a day sits in the archive: the picker's bounds and the neighbouring days. */
export interface ArchivePosition {
  oldest: string;
  newest: string;
  prev?: string;
  next?: string;
}

/**
 * The picker bounds and the published days either side of `date`.
 *
 * `dates` is the full archive, oldest first. `date` need not be in it: a day
 * that was never published still gets links to the nearest days that were.
 * Null when nothing has been published.
 */
export function archivePosition(dates: readonly string[], date: string): ArchivePosition | null {
  if (dates.length === 0) return null;
  const position: ArchivePosition = { oldest: dates[0], newest: dates[dates.length - 1] };
  for (const d of dates) {
    if (d < date) position.prev = d;
    else if (d > date) {
      position.next = d;
      break;
    }
  }
  return position;
}

/** "December 16, 2026" for 2026-12-16, read in UTC so the day never shifts. */
export function longDate(date: string): string {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(
    new Date(`${date}T00:00:00Z`),
  );
}

/** The page's permalink for a day. A query string, because that is what the picker form submits. */
export function dayHref(date: string): string {
  return `/?date=${date}`;
}

/**
 * The only inline resource on the page, allowed by hash (PAGE_CSP) rather than
 * 'unsafe-inline'. Colours meet WCAG AA contrast in both schemes; focus is
 * always visible.
 */
export const PAGE_STYLE = `
:root{color-scheme:light dark;--fg:#1a1a1a;--muted:#4a4a4a;--bg:#f7f5f0;--accent:#b3261e;--line:#d6d2c8}
@media (prefers-color-scheme:dark){:root{--fg:#f2efe8;--muted:#c4c0b6;--bg:#141414;--accent:#ff8a80;--line:#3a3a3a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.wrap{max-width:72rem;margin:0 auto;padding:1rem}
header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.5rem 1rem;border-bottom:4px solid var(--fg);padding-bottom:.5rem}
.brand{margin:0;font-weight:800;font-size:1.5rem;letter-spacing:.04em;text-transform:uppercase}
.brand a{color:var(--fg);text-decoration:none}
.tagline{margin:0;color:var(--muted)}
nav{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1.5rem;padding:.75rem 0;border-bottom:1px solid var(--line)}
form{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
input,button{font:inherit;color:inherit;background:transparent;border:2px solid var(--fg);border-radius:0;padding:.25rem .5rem;min-height:2.75rem}
button{cursor:pointer;font-weight:700}
h1{font-size:clamp(1.5rem,4vw,2.5rem);line-height:1.15;margin:1rem 0 .25rem}
h1 cite{font-style:normal}
.day{margin:0 0 1rem;color:var(--muted)}
figure{margin:0}
img{display:block;max-width:100%;max-height:85vh;width:auto;height:auto;background:var(--line)}
figcaption{margin-top:.5rem;color:var(--muted)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:1rem 0}
dt{font-weight:700}
dd{margin:0}
footer{border-top:1px solid var(--line);margin-top:1.5rem;padding-top:.75rem;color:var(--muted)}
`.trim();

let styleHash: Promise<string> | undefined;

/** Content-Security-Policy for the page: no script, images from this origin, the one stylesheet. */
export async function pageCsp(): Promise<string> {
  styleHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(PAGE_STYLE))
    .then((digest) => btoa(String.fromCharCode(...new Uint8Array(digest))));
  return [
    "default-src 'none'",
    "img-src 'self'",
    `style-src 'sha256-${await styleHash}'`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Strong ETag for a day page, from the inputs that are not write-once: the
 * day, its place in the archive, and the origin (the canonical link is
 * absolute). The metadata is write-once, so a conditional request that
 * matches is answered from the date list without reading it.
 */
export async function pageEtag(date: string, position: ArchivePosition, origin: string): Promise<string> {
  const parts = [PAGE_VERSION, origin, date, position.oldest, position.newest, position.prev ?? "", position.next ?? ""];
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("\n"))));
  const hex = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"page-${hex}"`;
}

/** What the archive nav shows: the picker (when anything is published) and the neighbouring days. */
function archiveNav(position: ArchivePosition | null, value: string | null): string {
  if (!position) return "";
  const { oldest, newest, prev, next } = position;
  const items: string[] = [];
  if (prev) {
    items.push(`<a href="${dayHref(prev)}" rel="prev">← Previous day</a>`);
  }
  const current = value && value >= oldest && value <= newest ? ` value="${value}"` : "";
  items.push(
    `<form method="get" action="/">` +
      `<label for="date">Go to a day</label>` +
      `<input type="date" id="date" name="date" min="${oldest}" max="${newest}"${current} ` +
      `aria-describedby="date-range">` +
      `<button type="submit">Show</button>` +
      `<span id="date-range" class="tagline">${escapeHtml(longDate(oldest))} to ${escapeHtml(longDate(newest))}</span>` +
      `</form>`,
  );
  if (next) items.push(`<a href="${dayHref(next)}" rel="next">Next day →</a>`);
  return `<nav aria-label="Archive">${items.join("")}</nav>`;
}

interface Shell {
  title: string;
  description: string;
  canonical?: string;
  position: ArchivePosition | null;
  pickerValue: string | null;
  main: string;
}

function shell({ title, description, canonical, position, pickerValue, main }: Shell): string {
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : "",
    `<link rel="alternate" type="application/atom+xml" title="${escapeHtml(FEED_TITLE)}" href="/api/feed.atom">`,
    `<style>${PAGE_STYLE}</style>`,
  ].filter(Boolean);
  return [
    `<!doctype html>`,
    `<html lang="en">`,
    `<head>`,
    ...head,
    `</head>`,
    `<body>`,
    `<div class="wrap">`,
    `<header><p class="brand"><a href="/">Bauhaus</a></p>` +
      `<p class="tagline">Daily stylized art from public-domain collections</p></header>`,
    archiveNav(position, pickerValue),
    `<main>${main}</main>`,
    `<footer><p><a href="/api/feed.atom">Atom feed</a> · <a href="/api/archive">Archive index (JSON)</a> · ` +
      `<a href="https://github.com/cascadiacollections/bauhaus">Source code</a></p></footer>`,
    `</div>`,
    `</body>`,
    `</html>`,
    "",
  ].join("\n");
}

/** One published day: the artwork, its credit and license, and the archive nav. */
export function renderDayPage(date: string, meta: FeedMetadata, position: ArchivePosition, origin: string): string {
  const title = clean(meta.title);
  const artist = clean(meta.artist) || clean(meta.photographer);
  const artistUrl = safeUrl(meta.photographer_url);
  const created = clean(meta.date);
  const source = clean(meta.source);
  const sourceName = sourceLabel(source) ?? source;
  const sourceUrl = safeUrl(meta.source_url);
  const license = clean(meta.license);
  const licenseUrl = safeUrl(meta.license_url);
  const styleArtist = clean(meta.style_artist);
  const styleTitle = clean(meta.style_title);
  const styleUrl = safeUrl(meta.style_source_url);

  const link = (html: string, href: string | null) => (href ? `<a href="${escapeHtml(href)}">${html}</a>` : html);
  const when = longDate(date);
  const heading = title || "Untitled";

  const dims = stylizedSize(meta);
  const size = dims ? ` width="${dims.width}" height="${dims.height}"` : "";
  // The bare permalink: a browser's Accept picks AVIF or WebP when it can
  // decode them, and the response carries Vary: Accept.
  const img =
    `<img src="/api/${date}" alt="${escapeHtml(artworkAlt(meta))}"${size} fetchpriority="high" decoding="async">`;

  let credit = `<cite>${escapeHtml(heading)}</cite>`;
  if (artist) credit += ` by ${link(escapeHtml(artist), artistUrl)}`;
  if (created && created !== date) credit += ` (${escapeHtml(created)})`;
  credit += ".";

  // The caption credits the work; the list says where it came from, under
  // what terms, and whose style it borrows.
  const facts: [string, string][] = [];
  if (sourceName) facts.push(["Source", link(escapeHtml(sourceName), sourceUrl)]);
  // In words, as bauhaus-android reads it out; the label keeps the version.
  if (license) facts.push(["License", link(escapeHtml(licenseLabel(license)), licenseUrl)]);
  if (styleArtist || styleTitle) {
    const style = styleTitle ? link(`<cite>${escapeHtml(styleTitle)}</cite>`, styleUrl) : "";
    const by = styleArtist ? escapeHtml(styleArtist) : "";
    facts.push(["Style", [style, by].filter(Boolean).join(" by ")]);
  }

  const main = [
    `<h1><cite>${escapeHtml(heading)}</cite></h1>`,
    `<p class="day"><time datetime="${date}">${escapeHtml(when)}</time></p>`,
    `<figure>${img}<figcaption>${credit}</figcaption></figure>`,
    facts.length
      ? `<dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`
      : "",
    `<p><a href="/api/${date}">Full-resolution image</a> · <a href="/api/${date}/original">Original</a> · ` +
      `<a href="/api/${date}.json">Metadata (JSON)</a></p>`,
  ].join("");

  const label = artist ? `${heading} by ${artist}` : heading;
  return shell({
    title: `${label} · Bauhaus, ${when}`,
    description: `${artworkAlt(meta)}. Bauhaus for ${when}.`,
    canonical: `${origin}${dayHref(date)}`,
    position,
    pickerValue: date,
    main,
  });
}

/**
 * The page when storage fails (503): GitHub is down, or the Worker could not
 * reach it. It used to be the API's JSON error, so a reader who came back
 * online to a failing upstream saw `{"error": ...}` as the page. `retry` is
 * the same day's address, built from a validated date, never the raw query.
 */
export function renderUnavailablePage(retry: string): string {
  const heading = "The artwork can't be loaded right now";
  return shell({
    title: `${heading} · Bauhaus`,
    description: heading,
    position: null,
    pickerValue: null,
    main: `<h1>${escapeHtml(heading)}</h1>` +
      `<p>The collection's storage did not answer. This is usually brief.</p>` +
      `<p><a href="${escapeHtml(retry)}">Try again</a></p>`,
  });
}

/**
 * A day that cannot be shown: never published (404), not a date (400), or an
 * archive with nothing in it yet (404, no picker). Links to the nearest
 * published days, so a gap in the archive is not a dead end.
 */
export function renderMissingPage(
  requested: string | null,
  position: ArchivePosition | null,
  reason: "missing" | "invalid" | "empty",
): string {
  let heading: string;
  let body: string;
  if (reason === "empty") {
    heading = "No artwork yet";
    body = "Nothing has been published yet. A new image is generated every day at 04:00 UTC.";
  } else if (reason === "invalid") {
    heading = "That isn't a date";
    body = position ? "Pick a day above, or give one in YYYY-MM-DD form." : "Give a date in YYYY-MM-DD form.";
  } else {
    heading = `No artwork for ${longDate(requested!)}`;
    body = position
      ? `Nothing was published that day. The archive runs from ${longDate(position.oldest)} to ${longDate(position.newest)}.`
      : "Nothing was published that day.";
  }
  return shell({
    title: `${heading} · Bauhaus`,
    description: heading,
    position,
    pickerValue: null,
    main: `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(body)}</p>` +
      (position ? `<p><a href="/">See the newest artwork</a></p>` : ""),
  });
}
