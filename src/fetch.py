"""Fetch artwork from Unsplash and museum APIs (Met Museum, Art Institute of Chicago)."""

import html
import os
import random
import re
import sys
import time
from dataclasses import asdict, dataclass
from typing import Protocol
from urllib.parse import urlsplit

import requests

from quality import MIN_ASPECT_RATIO, MIN_LANDSCAPE_ASPECT_RATIO, open_rgb, score_image

NSFW_PATTERN = re.compile(
    r"\b(nude|naked|bather|bathers|bathing|odalisque|venus|cupid|"
    r"nymph|nymphs|erotic|sensual|courtesan|harem|leda|danae|susanna)\b",
    re.IGNORECASE,
)

# Met Museum departments biased toward landscapes and scenic art.
MET_DEPARTMENTS = [
    11,  # European Paintings (landscapes, seascapes)
    21,  # Modern Art
    6,   # Asian Art (landscapes, screens)
    19,  # Photographs
    9,   # Drawings and Prints
]

# Positive signal: title words that suggest landscapes/seascapes
LANDSCAPE_PATTERN = re.compile(
    r"\b(landscape|seascape|coast|shore|river|lake|sea|ocean|harbor|harbour|"
    r"mountain|valley|field|meadow|garden|forest|wood|woods|trees|"
    r"sunset|sunrise|morning|evening|night|sky|clouds|storm|rain|snow|winter|spring|summer|autumn|"
    r"bridge|road|path|village|town|church|cathedral|ruins|"
    r"view|scene|canal|pond|marsh|cliff|island|bay|cape|"
    r"moonlight|twilight|dawn|dusk)\b",
    re.IGNORECASE,
)

# Negative signal: skip portraits, figurative, and small objects
SKIP_SUBJECT_PATTERN = re.compile(
    r"\b(portrait|self-portrait|bust|head of|figure|figures|"
    r"man standing|woman standing|seated man|seated woman|"
    r"madonna|crucifixion|pietà|pieta|saint \w+|"
    r"plate|bowl|cup|vase|jug|pitcher|teapot|bottle|"
    r"coin|medal|badge|brooch|ring|necklace|bracelet|"
    r"nail|sword|dagger|helmet|armor|shield)\b",
    re.IGNORECASE,
)

# Search terms for landscapes_only runs, one picked per candidate.
LANDSCAPE_QUERIES = ("landscape", "seascape", "river", "coast", "mountain", "sunset",
                     "harbor", "garden", "forest", "village", "sky", "winter")

# Network failures tolerated before a source is declared unreachable.
MAX_ATTEMPTS = 10

# Candidate artworks examined before a source is declared unco-operative.
#
# This is a separate budget from MAX_ATTEMPTS, and deliberately larger. Both
# used to come out of one counter of ten, so a source that was perfectly
# healthy but kept offering portrait-format paintings — the Met routinely does;
# `landscapes_only` rejects every one of them — exhausted the same budget an
# outage would, and the run died having never seen a single network error. That
# is what happened on 2026-08-31: one NSFW title, two portrait rejections, and
# seven searches that returned nothing usable were enough to end the day with
# no artwork published at all.
MAX_CANDIDATES = 25

# Backoff between *network* retries. Without it a source that is down absorbs
# all ten attempts in about two seconds and the run dies having given the
# upstream no time to recover — the opposite of what a retry loop is for.
# Content rejections (NSFW title, quality gate) do not sleep: those consume a
# candidate but nothing upstream needs to recover.
RETRY_BACKOFF_BASE_SEC = 1.5
RETRY_BACKOFF_MAX_SEC = 20.0


def _retry_delay(attempt: int) -> float:
    """Exponential backoff with jitter for retry number ``attempt`` (0-based)."""
    capped = min(RETRY_BACKOFF_BASE_SEC * (2 ** attempt), RETRY_BACKOFF_MAX_SEC)
    # Jitter spreads retries so a shared outage does not resynchronise them.
    return capped * (0.5 + random.random() / 2)


def _sleep_before_retry(attempt: int) -> None:
    """Sleep between network retries, skipping the wait after the last one."""
    if attempt >= MAX_ATTEMPTS - 1:
        return
    time.sleep(_retry_delay(attempt))


def _exhausted(name: str, network_failures: int, candidates: int) -> RuntimeError:
    """Build the error for a source that ran out of one of its two budgets.

    The two exhaustion modes want different responses — an unreachable source
    is an outage to wait out, a source whose candidates all get filtered is a
    reason to try a different collection — so the message says which happened.
    """
    if network_failures >= MAX_ATTEMPTS:
        return RuntimeError(f"Failed to fetch from {name} after {MAX_ATTEMPTS} attempts")
    return RuntimeError(
        f"Failed to fetch from {name}: all {candidates} candidate artworks were "
        "rejected by the NSFW, subject, or quality filters"
    )


@dataclass(slots=True)
class Artwork:
    title: str
    artist: str
    date: str
    source: str
    source_url: str
    image_bytes: bytes
    content_type: str = "image/jpeg"
    photographer: str = ""
    photographer_url: str = ""

    def to_metadata(self) -> dict:
        d = {k: v for k, v in asdict(self).items() if k != "image_bytes"}
        if self.source in ("met", "artic"):
            d["license"] = "CC0-1.0"
            d["license_url"] = "https://creativecommons.org/publicdomain/zero/1.0/"
        elif self.source == "unsplash":
            d["license"] = "Unsplash License"
            d["license_url"] = "https://unsplash.com/license"
        return d


# What a record with a missing optional field publishes. These match what the
# rest of the pipeline already shows for a missing value: the release body and
# the feed both say "Untitled", the museum fetchers have always said "Unknown
# artist", and an empty date is how the manifest and the feed mean "unknown"
# (the feed leaves it out of the credit line).
UNTITLED = "Untitled"
UNKNOWN_ARTIST = "Unknown artist"
UNKNOWN_DATE = ""

# AIC image IDs are UUIDs. They are interpolated into the IIIF URL path, so
# anything else is refused rather than escaped.
_AIC_IMAGE_ID = re.compile(r"^[A-Za-z0-9-]+$")
_UNPAIRED_SURROGATE = re.compile(r"[\ud800-\udfff]")
# Collection APIs are HTML-backed: a field can carry an entity ("&amp;",
# "&#8217;") or inline markup ("<i>Title</i>"). Published, those reach the
# JSON as literal text, and every client (and the feed's escaping) shows
# "&amp;" to the reader. Only complete entities are decoded (html.unescape
# alone also turns "&copy 1890" into "(c) 1890"), and only inline formatting
# tags are dropped, so a title such as "<Untitled>" survives.
_ENTITY = re.compile(r"&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});")
_INLINE_TAG = re.compile(
    r"</?(a|b|br|cite|em|font|i|p|small|span|strong|sub|sup|u)(?:\s[^<>]*)?/?>", re.IGNORECASE,
)
# A line or paragraph break separates words; the inline tags do not.
_BREAK_TAGS = {"br", "p"}
# Control characters other than whitespace; NUL and ESC have no place in a credit.
_CONTROL = re.compile(r"[\x00-\x08\x0e-\x1b\x7f-\x9f]")
# Any run of whitespace, including the ideographic space (U+3000) and the
# newlines AIC puts in display fields, becomes one space.
_SPACES = re.compile(r"\s+")


class UnusableRecord(ValueError):
    """A source answered, but with a record that cannot be published.

    Raised at the boundary where a museum's JSON becomes an Artwork. Only
    required data (an object ID, an image) makes a record unusable; optional
    fields are normalised by _text instead.
    """


def _text(value: object, default: str) -> str:
    """Normalise an optional text field from a museum API.

    Null, missing, blank and wrong-typed values become ``default``. A bare
    number is kept as text (a date of 1889 is still a date).
    """
    if isinstance(value, str):
        # json.loads turns an escape such as "\ud83d" into half of a surrogate
        # pair: a str that no UTF-8 stream accepts, so printing the title of
        # the day's artwork raised UnicodeEncodeError after a successful fetch.
        text = _UNPAIRED_SURROGATE.sub("\ufffd", value)
        text = _ENTITY.sub(lambda m: html.unescape(m.group()), text)
        text = _INLINE_TAG.sub(lambda m: " " if m.group(1).lower() in _BREAK_TAGS else "", text)
        # Decoding can yield a surrogate (&#xD800;) or a control (&#27;) again.
        text = _CONTROL.sub("", _UNPAIRED_SURROGATE.sub("\ufffd", text))
        return _SPACES.sub(" ", text).strip() or default
    if isinstance(value, int | float) and not isinstance(value, bool):
        return str(value)
    return default


def _object(value: object, what: str) -> dict:
    if not isinstance(value, dict):
        raise UnusableRecord(f"{what} is {type(value).__name__}, not an object")
    return value


def _object_id(value: object, what: str) -> int:
    # bool is an int subclass; True is not an object ID.
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise UnusableRecord(f"{what} is {value!r}, not an object ID")
    return value


def _host(url: str) -> str | None:
    # "https://" has no host, and requests then raised InvalidURL, which was
    # counted as a network failure rather than skipping the record.
    try:
        return urlsplit(url).hostname
    except ValueError:  # "http://[oops"
        return None


def _http_url(value: object, what: str) -> str:
    if (
        not isinstance(value, str)
        or not value.strip().lower().startswith(("https://", "http://"))
        or not _host(value.strip())
    ):
        raise UnusableRecord(f"{what} is {value!r}, not an http(s) URL")
    url = value.strip()
    try:
        # urlsplit is more forgiving than the client that has to fetch this: a
        # space in the host or a port of 99999 parsed, and then failed in the
        # session as InvalidURL, retried with a backoff like a network failure.
        requests.Request("GET", url).prepare()
        url.encode()  # an unpaired surrogate can be requested, but not published
    except (requests.RequestException, ValueError):
        raise UnusableRecord(f"{what} is {value!r}, not a URL that can be requested") from None
    return url


def _optional_http_url(value: object) -> str:
    """An optional link as published: an http(s) URL, or empty.

    Credits are opened as links by every client, so a ``javascript:`` or
    ``file:`` value is dropped here rather than published for each reader to
    filter.
    """
    try:
        return _http_url(value, "link")
    except UnusableRecord:
        return ""


def _image_bytes(content: object, what: str) -> bytes:
    """Require a decodable image, whether or not the quality gate runs."""
    if not isinstance(content, bytes | bytearray) or not content:
        raise UnusableRecord(f"{what} is empty")
    try:
        open_rgb(bytes(content))
    except Exception as exc:
        raise UnusableRecord(f"{what} does not decode as an image ({exc})") from None
    return bytes(content)


def is_safe_title(title: str) -> bool:
    return not NSFW_PATTERN.search(title)


def is_preferred_subject(title: str) -> bool:
    """Return True if the title suggests a landscape/seascape (not a portrait or small object)."""
    return not SKIP_SUBJECT_PATTERN.search(title)


def is_landscape(title: str) -> bool:
    """Return True if the title strongly suggests a landscape or seascape."""
    return bool(LANDSCAPE_PATTERN.search(title))


USER_AGENT = "Bauhaus/0.1 (https://github.com/cascadiacollections/bauhaus; CC0 art service)"

# AIC sits behind a Cloudflare bot challenge that 403s any User-Agent containing
# a URL. Their API docs ask for contact details in AIC-User-Agent instead.
AIC_HEADERS = {
    "User-Agent": "Bauhaus/0.1 (CC0 art service)",
    "AIC-User-Agent": USER_AGENT,
}

# The AIC artworks search, filtered to public-domain works. The plain
# /api/v1/artworks listing ignores ?is_public_domain=true: it pages through all
# ~133k artworks, about half of them in copyright, and the pipeline would have
# published whatever it drew as CC0. The search applies the filter (~62k
# works), but only its first 1000 results can be paged to.
AIC_PUBLIC_DOMAIN_QUERY = {"query[term][is_public_domain]": "true"}
AIC_SEARCH_WINDOW = 1000
AIC_FIELDS = "id,title,artist_title,date_display,image_id,artwork_type_title,is_public_domain"


def _is_public_domain(flag: object) -> bool:
    """True only for a record that says, as JSON true, that it is public domain.

    A missing, null, string or numeric flag is not a licence: the work is
    published under CC0-1.0 on the strength of this field alone.
    """
    return flag is True


_session = requests.Session()
_session.headers.update({"User-Agent": USER_AGENT})


# Largest image download accepted. Museum masters run to tens of megabytes;
# without a cap a source that sent an endless or enormous body was read into
# memory whole before anything looked at it.
MAX_IMAGE_BYTES = 100 * 1024 * 1024


def _get(
    url: str,
    timeout: int = 30,
    headers: dict | None = None,
    params: dict | None = None,
    max_bytes: int | None = None,
) -> requests.Response:
    """GET ``url``; with ``max_bytes``, a longer body is an UnusableRecord, read no further."""
    if max_bytes is None:
        resp = _session.get(url, timeout=timeout, headers=headers, params=params)
        resp.raise_for_status()
        return resp

    resp = _session.get(url, timeout=timeout, headers=headers, params=params, stream=True)
    try:
        resp.raise_for_status()
        declared = resp.headers.get("Content-Length", "")
        if declared.isdigit() and int(declared) > max_bytes:
            raise UnusableRecord(f"{url} is {declared} bytes, over the {max_bytes}-byte limit")
        body = bytearray()
        for chunk in resp.iter_content(chunk_size=1 << 16):
            body += chunk
            if len(body) > max_bytes:
                raise UnusableRecord(f"{url} is over the {max_bytes}-byte limit")
        # What requests itself does once a streamed body has been read, so
        # .content works as it does without stream=True.
        resp._content = bytes(body)
    finally:
        resp.close()
    return resp


def _check_quality(image_bytes: bytes, landscape_orientation: bool = False) -> tuple[bool, str]:
    """Run quality scoring on raw image bytes.

    Args:
        image_bytes: Raw encoded image.
        landscape_orientation: When True, reject portrait-format images. The
            museum APIs offer no orientation filter of their own, so this is
            where that constraint is applied.

    Returns (passed, reason).  If passed is True, reason is empty.
    """
    try:
        img = open_rgb(image_bytes)
    except Exception:
        return False, "could not decode image"
    min_ratio = MIN_LANDSCAPE_ASPECT_RATIO if landscape_orientation else MIN_ASPECT_RATIO
    result = score_image(img, min_aspect_ratio=min_ratio)
    if not result["pass"]:
        reasons = []
        if not result["resolution_ok"]:
            reasons.append(f"resolution {result['width']}x{result['height']}")
        if not result["aspect_ratio_ok"]:
            reasons.append(f"aspect ratio {result['width']}:{result['height']}")
        if not result["sharpness_ok"]:
            reasons.append(f"sharpness={result['sharpness']}")
        return False, ", ".join(reasons)
    return True, ""


def fetch_met(landscapes_only: bool = True, quality_gate: bool = True) -> Artwork:
    """Fetch a random public domain artwork from the Metropolitan Museum."""
    network_failures = 0
    candidates = 0
    while candidates < MAX_CANDIDATES and network_failures < MAX_ATTEMPTS:
        candidates += 1
        try:
            dept_id = random.choice(MET_DEPARTMENTS)
            if landscapes_only:
                query = random.choice(LANDSCAPE_QUERIES)
            else:
                query = "*"
            # v1/search was retired 2026-10-01 (410 Gone). v1.1 is paginated
            # (offset/limit, max 500 per page) and reports the full match count
            # in `total`, so sample uniformly by fetching one ID at a random offset.
            search_url = "https://collectionapi.metmuseum.org/public/collection/v1.1/search"
            params = {"departmentId": dept_id, "hasImages": "true",
                      "isPublicDomain": "true", "q": query}
            total = _object(
                _get(search_url, params={**params, "limit": 1}, timeout=15).json(), "Met search",
            ).get("total") or 0
            if not isinstance(total, int) or isinstance(total, bool) or total < 0:
                raise UnusableRecord(f"Met search total is {total!r}")
            if not total:
                print(f"No Met results for department {dept_id} / '{query}'", file=sys.stderr)
                continue

            search = _object(_get(
                search_url,
                params={**params, "offset": random.randrange(total), "limit": 1},
                timeout=15,
            ).json(), "Met search page")
            obj_ids = search.get("objectIDs") or []
            if not obj_ids:
                print(f"No Met results for department {dept_id} / '{query}'", file=sys.stderr)
                continue
            if not isinstance(obj_ids, list):
                raise UnusableRecord(f"Met objectIDs is {type(obj_ids).__name__}, not a list")

            obj_id = _object_id(obj_ids[0], "Met objectID")
            obj = _object(_get(
                f"https://collectionapi.metmuseum.org/public/collection/v1/objects/{obj_id}",
                timeout=15,
            ).json(), f"Met object {obj_id}")

            # The search's isPublicDomain=true is not a filter: v1.1 returns the
            # same total with it, without it and with =false. Only the record's
            # own flag says the work is public domain, and that is what lets
            # the metadata call it CC0.
            if not _is_public_domain(obj.get("isPublicDomain")):
                print(f"Met object {obj_id} is not public domain", file=sys.stderr)
                continue
            if not obj.get("primaryImage"):
                print(f"Met object {obj_id} has no primary image", file=sys.stderr)
                continue
            img_url = _http_url(obj["primaryImage"], f"Met object {obj_id} primaryImage")

            title = _text(obj.get("title"), UNTITLED)
            if not is_safe_title(title):
                print(f"Skipping NSFW: {title}", file=sys.stderr)
                continue
            if landscapes_only and not is_preferred_subject(title):
                print(f"Skipping figurative: {title}", file=sys.stderr)
                continue

            img_resp = _get(img_url, timeout=60, max_bytes=MAX_IMAGE_BYTES)
            image_bytes = _image_bytes(img_resp.content, f"Met object {obj_id} image")

            if quality_gate:
                passed, reason = _check_quality(
                    image_bytes, landscape_orientation=landscapes_only,
                )
                if not passed:
                    print(f"Quality gate rejected: {reason} ({title})", file=sys.stderr)
                    continue

            return Artwork(
                title=title,
                artist=_text(obj.get("artistDisplayName"), UNKNOWN_ARTIST),
                date=_text(obj.get("objectDate"), UNKNOWN_DATE),
                source="met",
                source_url=f"https://www.metmuseum.org/art/collection/search/{obj_id}",
                image_bytes=image_bytes,
                content_type=_text(img_resp.headers.get("Content-Type"), "image/jpeg"),
            )
        except UnusableRecord as e:
            # A content rejection like the filters above: it spends a
            # candidate, not a network attempt, and does not back off.
            print(f"Skipping unusable Met record: {e}", file=sys.stderr)
        except requests.RequestException as e:
            print(f"Met attempt {network_failures + 1} failed: {e}", file=sys.stderr)
            # The increment at the top of the loop is for a candidate that was
            # examined. A transport failure is not one of those: it has its
            # own budget, and charging it here is how a few blips used to
            # shorten a healthy museum's candidate list.
            candidates -= 1
            _sleep_before_retry(network_failures)
            network_failures += 1

    raise _exhausted("Met Museum", network_failures, candidates)


def fetch_artic(landscapes_only: bool = True, quality_gate: bool = True) -> Artwork:
    """Fetch a random public domain artwork from the Art Institute of Chicago."""
    network_failures = 0
    candidates = 0
    while candidates < MAX_CANDIDATES and network_failures < MAX_ATTEMPTS:
        candidates += 1
        try:
            page = random.randint(1, AIC_SEARCH_WINDOW)
            params: dict = {**AIC_PUBLIC_DOMAIN_QUERY, "fields": AIC_FIELDS, "limit": 1, "page": page}
            if landscapes_only:
                # Ranks landscapes first; each term has its own 1000-result window.
                params["q"] = random.choice(LANDSCAPE_QUERIES)
            resp = _get(
                "https://api.artic.edu/api/v1/artworks/search",
                params=params,
                timeout=15,
                headers=AIC_HEADERS,
            ).json()

            data = _object(resp, f"AIC page {page}").get("data") or []
            if not isinstance(data, list):
                raise UnusableRecord(f"AIC page {page} data is {type(data).__name__}, not a list")
            if not data:
                print(f"No AIC artwork on page {page}", file=sys.stderr)
                continue

            item = _object(data[0], f"AIC page {page} artwork")
            item_id = _object_id(item.get("id"), f"AIC page {page} artwork id")
            if not _is_public_domain(item.get("is_public_domain")):
                print(f"AIC artwork {item_id} is not public domain", file=sys.stderr)
                continue
            image_id = item.get("image_id")
            if not image_id:
                print(f"AIC artwork {item_id} has no image", file=sys.stderr)
                continue
            if not isinstance(image_id, str) or not _AIC_IMAGE_ID.match(image_id):
                raise UnusableRecord(f"AIC artwork {item_id} image_id is {image_id!r}")

            title = _text(item.get("title"), UNTITLED)
            artwork_type = _text(item.get("artwork_type_title"), "")

            if not is_safe_title(title):
                print(f"Skipping NSFW: {title}", file=sys.stderr)
                continue
            if landscapes_only and not is_preferred_subject(title):
                print(f"Skipping figurative: {title} [{artwork_type}]", file=sys.stderr)
                continue

            # Prefer paintings, prints, drawings, photographs — skip sculptures, textiles, etc.
            good_types = {"Painting", "Print", "Drawing and Watercolor", "Photograph",
                          "Woodblock Print", "Lithograph", "Etching"}
            if landscapes_only and artwork_type and artwork_type not in good_types:
                print(f"Skipping type '{artwork_type}': {title}", file=sys.stderr)
                continue

            # AIC's IIIF server only serves public-domain images up to 843px wide.
            # Larger sizes 307-redirect to 843 for some clients and 403 outright
            # for others (GitHub-hosted runners), so request 843 directly.
            iiif_url = f"https://www.artic.edu/iiif/2/{image_id}/full/843,/0/default.jpg"
            img_resp = _get(iiif_url, timeout=60, headers=AIC_HEADERS, max_bytes=MAX_IMAGE_BYTES)
            image_bytes = _image_bytes(img_resp.content, f"AIC artwork {item_id} image")

            if quality_gate:
                passed, reason = _check_quality(
                    image_bytes, landscape_orientation=landscapes_only,
                )
                if not passed:
                    print(f"Quality gate rejected: {reason} ({title})", file=sys.stderr)
                    continue

            return Artwork(
                title=title,
                artist=_text(item.get("artist_title"), UNKNOWN_ARTIST),
                date=_text(item.get("date_display"), UNKNOWN_DATE),
                source="artic",
                source_url=f"https://www.artic.edu/artworks/{item_id}",
                image_bytes=image_bytes,
                content_type="image/jpeg",
            )
        except UnusableRecord as e:
            print(f"Skipping unusable AIC record: {e}", file=sys.stderr)
        except requests.RequestException as e:
            print(f"AIC attempt {network_failures + 1} failed: {e}", file=sys.stderr)
            candidates -= 1
            _sleep_before_retry(network_failures)
            network_failures += 1

    raise _exhausted("AIC", network_failures, candidates)


def fetch_unsplash(landscapes_only: bool = True, quality_gate: bool = True) -> Artwork:
    """Fetch a random landscape photo from Unsplash."""
    try:
        access_key = os.environ["UNSPLASH_ACCESS_KEY"]
    except KeyError:
        raise RuntimeError(
            "UNSPLASH_ACCESS_KEY is not set. Unsplash needs an API key; the "
            "CC0 museum sources do not — try --source met or --source artic."
        ) from None
    network_failures = 0
    candidates = 0
    while candidates < MAX_CANDIDATES and network_failures < MAX_ATTEMPTS:
        candidates += 1
        try:
            params: dict = {}
            if landscapes_only:
                params["query"] = "landscape"
                params["orientation"] = "landscape"
            resp = _get(
                "https://api.unsplash.com/photos/random",
                headers={"Authorization": f"Client-ID {access_key}"},
                timeout=15,
                params=params,
            )
            data = _object(resp.json(), "Unsplash photo")

            description = f"{_text(data.get('description'), '')} {_text(data.get('alt_description'), '')}"
            if not is_safe_title(description):
                print(f"Skipping NSFW: {description.strip()}", file=sys.stderr)
                continue

            raw_url = _http_url(_object(data.get("urls"), "Unsplash urls").get("raw"), "Unsplash urls.raw")
            source_url = _http_url(
                _object(data.get("links"), "Unsplash links").get("html"), "Unsplash links.html",
            )

            # Download UHD image. As params, not "&w=..." appended to the string:
            # a raw URL without a query string became a different path.
            img_resp = _get(raw_url, timeout=60, params={"w": 3840, "q": 85}, max_bytes=MAX_IMAGE_BYTES)
            image_bytes = _image_bytes(img_resp.content, "Unsplash image")

            if quality_gate:
                passed, reason = _check_quality(
                    image_bytes, landscape_orientation=landscapes_only,
                )
                if not passed:
                    print(f"Quality gate rejected: {reason}", file=sys.stderr)
                    continue

            # The credit is optional, whatever shape it arrives in.
            user = data.get("user")
            user = user if isinstance(user, dict) else {}
            links = user.get("links")
            links = links if isinstance(links, dict) else {}
            title = _text(data.get("alt_description"), "") or _text(
                data.get("description"), UNTITLED,
            )

            return Artwork(
                # Only the first letter: str.capitalize() also lowercased the
                # rest, turning "Mount Rainier" into "Mount rainier".
                title=title[:1].upper() + title[1:],
                # The museums' wording, so clients see one "unknown" credit.
                artist=_text(user.get("name"), UNKNOWN_ARTIST),
                date="",
                source="unsplash",
                source_url=source_url,
                image_bytes=image_bytes,
                content_type=_text(img_resp.headers.get("Content-Type"), "image/jpeg"),
                photographer=_text(user.get("name"), ""),
                photographer_url=_optional_http_url(links.get("html")),
            )
        except UnusableRecord as e:
            # As for the museums: a record that cannot be published spends a
            # candidate, not a network attempt, and the next one gets its turn.
            print(f"Skipping unusable Unsplash record: {e}", file=sys.stderr)
        except requests.RequestException as e:
            print(f"Unsplash attempt {network_failures + 1} failed: {e}", file=sys.stderr)
            candidates -= 1
            _sleep_before_retry(network_failures)
            network_failures += 1

    raise _exhausted("Unsplash", network_failures, candidates)


class _Fetcher(Protocol):
    def __call__(self, landscapes_only: bool = True, quality_gate: bool = True) -> Artwork: ...


_FETCHERS: dict[str, _Fetcher] = {
    "unsplash": fetch_unsplash,
    "met": fetch_met,
    "artic": fetch_artic,
}

# Sources a failing source may fall back to. Both are CC0 and neither needs an
# API key, so a run that started on one and finished on the other publishes an
# image under exactly the licence terms the scheduled pipeline promises.
# Unsplash is deliberately absent: its images are not CC0, it needs a key that
# may not be configured, and asking for it is always a deliberate choice.
CC0_SOURCES = ("met", "artic")


def fetch_artwork(
    source: str = "unsplash",
    landscapes_only: bool = True,
    quality_gate: bool = True,
    fallback: bool = True,
    emergency_fallback: bool = False,
) -> Artwork:
    """Fetch artwork from the specified source.

    Args:
        source: "unsplash", "met", or "artic"
        landscapes_only: When True (default), bias toward landscapes/seascapes
                         and filter out portraits, small objects, etc.
        quality_gate: When True (default), reject images that fail resolution,
                      aspect ratio, or sharpness checks during fetching.
        fallback: When True (default), try the remaining CC0 collections if the
                  requested one comes up empty. One museum having a bad morning
                  used to mean no artwork was published for that date at all —
                  and because /api/today follows latest.json, the site then
                  served the *previous* day's image with nothing to say it was
                  stale. Two independent collections is a much cheaper way to
                  keep the day's slot filled than a retry of the whole run.
        emergency_fallback: When True, try Unsplash after both CC0 collections
                  have failed (and only then — this never shortens the CC0
                  chain). Off by default: Unsplash's licence is not CC0 and it
                  needs a key that may not be configured, so reaching for it is
                  a deliberate choice, not automatic. It exists for the case
                  the CC0 chain alone does not cover — both museums down at
                  once, e.g. the Met's search API returning 410 and the AIC
                  IIIF host returning 403 simultaneously since 2026-10-02 —
                  where the alternative is publishing nothing for the day.
    """
    fetcher = _FETCHERS.get(source)
    if not fetcher:
        raise ValueError(f"Unknown source: {source}. Available: {', '.join(_FETCHERS)}")

    chain = [source]
    if fallback:
        chain += [s for s in CC0_SOURCES if s != source]
    if fallback and emergency_fallback and "unsplash" not in chain:
        chain.append("unsplash")

    # The chain's order is fixed by ``source`` alone, so for a given date the
    # same set of sources being up always settles on the same one.
    errors: list[str] = []
    for name in chain:
        try:
            return _FETCHERS[name](landscapes_only=landscapes_only, quality_gate=quality_gate)
        except RuntimeError as exc:
            # A fetcher's own "ran out of attempts/candidates" verdict.
            errors.append(f"{name}: {exc}")
            reason = str(exc)
        except Exception as exc:
            # Anything else is a record or response shape the validation did
            # not anticipate. It costs this source, not the day: the other
            # museum still gets its turn. KeyboardInterrupt and SystemExit are
            # not Exceptions and still stop the run.
            reason = f"{type(exc).__name__}: {exc}"
            errors.append(f"{name}: {reason}")
        if name != chain[-1]:
            print(f"Source '{name}' failed ({reason}) — falling back.", file=sys.stderr)

    # Nothing is published from here: main() lets this propagate and the run
    # fails before style transfer or upload.
    raise RuntimeError("Every source failed — " + "; ".join(errors))
