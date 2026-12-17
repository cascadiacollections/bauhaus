"""Property tests for fetch.py — the boundary where API responses become an Artwork.

Whatever a source sends (missing fields, nulls, wrong types, text no encoder
accepts, images that are not images), a fetcher must do one of two things:
return an Artwork the rest of the pipeline can publish, or run out of
candidates and raise its RuntimeError. Nothing else may escape, a malformed
record must never be retried as if the network had failed, and nothing in a
record may steer a request to a fixed-host API somewhere else.
"""

import json
import re
from dataclasses import fields
from datetime import UTC, date, datetime
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
import requests
from fuzzing import awkward_text, damaged, encode, images, json_values, mostly, mutated, or_junk
from hypothesis import given
from hypothesis import strategies as st
from PIL import Image

import fetch
import main
from quality import open_rgb
from upload import _release_body, prepare_metadata_for_upload, serialize_metadata

# --- A stand-in for the network ------------------------------------------------

_NOT_JSON = object()

_MET_OBJECT = re.compile(r"https://collectionapi\.metmuseum\.org/public/collection/v1/objects/\d+")
_AIC_IMAGE = re.compile(r"https://www\.artic\.edu/iiif/2/[A-Za-z0-9-]+/full/843,/0/default\.jpg")
_AIC_SEARCH = "https://api.artic.edu/api/v1/artworks/search"

# The field that makes a record publishable as CC0-1.0, per route.
_PUBLIC_DOMAIN_FIELD = {"met_object": "isPublicDomain", "aic_listing": "is_public_domain"}


class _Response:
    def __init__(self, payload=None, content: bytes = b"", content_type: str | None = "image/jpeg"):
        self._payload = payload
        self.content = content
        self.headers = {} if content_type is None else {"Content-Type": content_type}

    def json(self):
        if self._payload is _NOT_JSON:
            raise requests.exceptions.JSONDecodeError("Expecting value", "<html>", 0)
        return self._payload


class FakeApi:
    """Replaces fetch._get: scripted bodies per endpoint, cycled, and no network.

    It refuses what the real session would refuse before sending anything, by
    asking requests to prepare the URL, and it fails the test outright if a
    request to one of the fixed-host APIs is not the exact shape the code is
    supposed to build.
    """

    def __init__(self, bodies: dict[str, list], image_bodies: list[tuple[bytes, str | None]]):
        self.bodies = bodies
        self.image_bodies = image_bodies
        self.served: dict[str, int] = {}
        self.transport_errors = 0
        self.unpreparable: list[str] = []
        # The last record body served per route: the one a returned Artwork came from.
        self.last: dict[str, object] = {}

    def _next(self, route: str):
        index = self.served.get(route, 0)
        self.served[route] = index + 1
        options = self.image_bodies if route == "image" else self.bodies[route]
        return options[index % len(options)]

    def __call__(self, url, timeout=30, headers=None, params=None, max_bytes=None):
        assert isinstance(url, str), f"_get was given {url!r}, not a URL"
        try:
            prepared = requests.Request("GET", url, params=params).prepare()
        except requests.RequestException:
            self.unpreparable.append(url)
            raise
        assert prepared.url is not None
        if not prepared.url.startswith(("https://", "http://")):
            self.unpreparable.append(url)
            raise requests.exceptions.InvalidSchema(url)

        if url.startswith("https://collectionapi.metmuseum.org/"):
            if url.endswith("/v1.1/search"):
                route = "met_search"
            else:
                assert _MET_OBJECT.fullmatch(url), f"unexpected Met request {url!r}"
                route = "met_object"
        elif url.startswith("https://api.artic.edu/"):
            # The plain /artworks listing ignores is_public_domain; only the
            # search applies it, and only within its first 1000 results.
            assert url == _AIC_SEARCH, f"unexpected AIC request {url!r}"
            assert params is not None and params.get("query[term][is_public_domain]") == "true", params
            assert "is_public_domain" in params["fields"].split(","), params
            assert params["limit"] * params["page"] <= 1000, params
            route = "aic_listing"
        elif url.startswith("https://www.artic.edu/"):
            assert _AIC_IMAGE.fullmatch(url), f"unexpected AIC image request {url!r}"
            route = "image"
        elif url.startswith("https://api.unsplash.com/"):
            assert url == "https://api.unsplash.com/photos/random"
            route = "unsplash_photo"
        else:
            route = "image"

        body = self._next(route)
        self.last[route] = body
        if route == "image":
            content, content_type = body
            return _Response(content=content, content_type=content_type)
        if body is _NOT_JSON:
            self.transport_errors += 1
        return _Response(payload=body)


# --- Response bodies -----------------------------------------------------------

_TITLES = ["View of the Seine", "Harbor at Dusk", "a lake below Mount Hood", "Winter Landscape", "Untitled"]
title_text = mostly(st.sampled_from(_TITLES), awkward_text, odds=3)

# URLs as an API might send them: fine, odd but usable, and unusable in ways
# that only show up when something tries to connect.
url_text = mostly(
    st.sampled_from(
        [
            "https://images.example/7.jpg",
            "https://images.example/7.jpg?ixid=1",
            "http://images.example/a b.jpg",
            "HTTPS://IMAGES.EXAMPLE/7.JPG",
            " https://images.example/7.jpg ",
            "https://user:pw@images.example/7.jpg",
            "https://images.example:8443/7.jpg",
            "https://[::1]/7.jpg",
            "https://xn--bcher-kva.example/7.jpg",
        ]
    ),
    st.one_of(
        st.sampled_from(
            [
                "https://exa mple.com/7.jpg",
                "https://images.example:99999/7.jpg",
                "https://images.example:abc/7.jpg",
                "https://\ud83d.example/7.jpg",
                "https://images.example/\x00.jpg",
                "https://[::1/7.jpg",
                "https://",
                "http://[oops/x.jpg",
                "https:///x.jpg",
                "//images.example/7.jpg",
                "ftp://images.example/7.jpg",
                "file:///etc/passwd",
                "javascript:alert(1)",
                "images.example/7.jpg",
                "https://.",
                "https://*.example/7.jpg",
                "https://images.example\\@evil.example/7.jpg",
                "https://a..b/7.jpg",
                "http://" + "a" * 70 + ".example/",
            ]
        ),
        awkward_text.map(lambda s: f"https://images.example/{s}"),
        awkward_text.map(lambda s: f"https://{s}/7.jpg"),
    ),
    odds=3,
)

_maybe = st.none() | awkward_text

# Mostly public domain, as the filtered searches return; otherwise every way a
# flag can look true without being JSON true.
_public_domain_flag = mostly(
    st.just(True),
    st.sampled_from([False, None, "true", "True", 1, 1.0, [True], {"value": True}]),
    odds=3,
)


def _sometimes_not_json(bodies: st.SearchStrategy) -> st.SearchStrategy:
    return mostly(bodies, st.just(_NOT_JSON), odds=11)


met_search = or_junk(
    damaged(
        {
            "total": mostly(st.sampled_from([1, 2, 5000]), st.integers(min_value=0, max_value=10**6)),
            "objectIDs": mostly(
                st.lists(or_junk(st.integers(min_value=0, max_value=10**6), odds=12), min_size=1, max_size=3),
                st.none(),
            ),
        }
    ),
    odds=12,
)

met_object = or_junk(
    damaged(
        {
            "objectID": st.integers(min_value=0, max_value=10**6),
            "isPublicDomain": _public_domain_flag,
            "primaryImage": url_text,
            "title": title_text,
            "artistDisplayName": awkward_text,
            "objectDate": awkward_text | st.integers(min_value=-500, max_value=2100),
        }
    ),
    odds=12,
)

_aic_item = or_junk(
    damaged(
        {
            "id": st.integers(min_value=0, max_value=10**6),
            "is_public_domain": _public_domain_flag,
            "image_id": st.sampled_from(["abc-123", "2d484387-2509-5e8e-2c43-22f9981972eb"]) | awkward_text,
            "title": title_text,
            "artist_title": _maybe,
            "date_display": _maybe,
            "artwork_type_title": mostly(
                st.sampled_from(["Painting", "Print", "Photograph", "Etching", "Sculpture", None]),
                awkward_text,
            ),
        }
    ),
    odds=12,
)

aic_listing = or_junk(damaged({"data": st.lists(_aic_item, max_size=2)}, max_damage=1), odds=12)

unsplash_photo = or_junk(
    damaged(
        {
            "description": st.none() | title_text,
            "alt_description": st.none() | title_text,
            "urls": or_junk(damaged({"raw": url_text}, max_damage=1), odds=12),
            "links": or_junk(damaged({"html": url_text}, max_damage=1), odds=12),
            "user": st.none()
            | or_junk(
                damaged(
                    {
                        "name": _maybe,
                        "links": st.none() | or_junk(damaged({"html": url_text}, max_damage=1), odds=6),
                    },
                    max_damage=1,
                ),
                odds=6,
            ),
        }
    ),
    odds=12,
)


def _publishable_jpeg() -> bytes:
    """A landscape image that passes the quality gate: big enough and sharp."""
    pixels = np.random.default_rng(7).integers(0, 256, size=(520, 640, 3), dtype=np.uint8)
    return encode(Image.fromarray(pixels, "RGB"), "JPEG", quality=70)


_GOOD_IMAGE = _publishable_jpeg()

small_jpeg = images(modes=("RGB", "L", "CMYK")).map(lambda img: encode(img, "JPEG"))

image_body = st.tuples(
    mostly(
        st.just(_GOOD_IMAGE),
        st.one_of(
            small_jpeg,
            mutated(small_jpeg),
            st.sampled_from([b"", b"<html>403</html>", b"\xff\xd8\xff", b"GIF89a"]),
            st.binary(max_size=64),
        ),
        odds=2,
    ),
    st.sampled_from(["image/jpeg", "image/jpeg", "image/png", "text/html; charset=utf-8", "", None]),
)


def _script(route_bodies: dict[str, st.SearchStrategy]) -> st.SearchStrategy[FakeApi]:
    """A FakeApi with one to three scripted bodies per endpoint and one or two images."""
    return st.builds(
        FakeApi,
        st.fixed_dictionaries(
            {
                route: st.lists(_sometimes_not_json(bodies), min_size=1, max_size=3)
                for route, bodies in route_bodies.items()
            }
        ),
        st.lists(image_body, min_size=1, max_size=2),
    )


# --- What "publishable" means --------------------------------------------------

_TODAY = date(2026, 6, 9)
_GENERATED_AT = datetime(2026, 6, 9, 4, 0, 1, tzinfo=UTC)


def _reject_constant(token: str):
    raise AssertionError(f"metadata JSON contains {token}, which is not JSON")


def assert_publishable(art: fetch.Artwork, source: str) -> None:
    """Everything main() does with an Artwork between fetch and upload must work."""
    for field in fields(art):
        if field.name == "image_bytes":
            continue
        value = getattr(art, field.name)
        assert isinstance(value, str), f"{field.name} is {value!r}"
        # main() prints the title and artist; a lone surrogate from a JSON
        # escape makes print() raise on a UTF-8 stdout.
        value.encode("utf-8")
    assert art.source == source
    assert art.title.strip()
    assert art.artist.strip()
    assert art.source_url.lower().startswith(("https://", "http://"))
    requests.Request("GET", art.source_url).prepare()

    assert isinstance(art.image_bytes, bytes)
    image = open_rgb(art.image_bytes)
    assert image.mode == "RGB" and image.width >= 1 and image.height >= 1

    metadata = art.to_metadata()
    prepared = prepare_metadata_for_upload(metadata, today=_TODAY, generated_at=_GENERATED_AT)
    assert json.loads(serialize_metadata(prepared), parse_constant=_reject_constant) == prepared
    assert _release_body(prepared).strip()

    exif = main.extract_exif(art.image_bytes)
    assert all(isinstance(k, str) and isinstance(v, str) for k, v in exif.items())
    open_rgb(main.embed_exif(image, metadata))


def _run(fetcher, api: FakeApi, source: str, landscapes_only: bool, quality_gate: bool) -> None:
    with (
        patch("fetch._get", api),
        patch("fetch.time.sleep") as sleep,
        patch("fetch.MAX_CANDIDATES", 4),
        patch("fetch.MAX_ATTEMPTS", 3),
        patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "test-key"}),
    ):
        try:
            art = fetcher(landscapes_only=landscapes_only, quality_gate=quality_gate)
        except RuntimeError as exc:
            assert str(exc).startswith("Failed to fetch from "), exc
            art = None

    # A URL requests cannot even prepare is a property of the record, not of
    # the network: it must be skipped, not retried with a backoff.
    assert api.unpreparable == []
    if api.transport_errors == 0:
        assert sleep.call_count == 0, "a malformed record was treated as a network failure"

    if art is not None:
        assert_publishable(art, source)
        # Licensing: the record the Artwork came from said it is public
        # domain, as JSON true. Its metadata will say CC0-1.0.
        route = {"met": "met_object", "artic": "aic_listing"}.get(source)
        if route is not None:
            record = api.last[route]
            if route == "aic_listing":
                assert isinstance(record, dict)
                record = record["data"][0]
            assert isinstance(record, dict) and record.get(_PUBLIC_DOMAIN_FIELD[route]) is True, record
            assert art.to_metadata()["license"] == "CC0-1.0"
        if quality_gate:
            assert fetch._check_quality(art.image_bytes, landscape_orientation=landscapes_only) == (True, "")


@given(
    api=_script({"met_search": met_search, "met_object": met_object}),
    landscapes_only=st.booleans(),
    quality_gate=st.booleans(),
)
def test_met_returns_a_publishable_artwork_or_runs_out(api, landscapes_only, quality_gate):
    _run(fetch.fetch_met, api, "met", landscapes_only, quality_gate)


@given(api=_script({"aic_listing": aic_listing}), landscapes_only=st.booleans(), quality_gate=st.booleans())
def test_aic_returns_a_publishable_artwork_or_runs_out(api, landscapes_only, quality_gate):
    _run(fetch.fetch_artic, api, "artic", landscapes_only, quality_gate)


@given(
    api=_script({"unsplash_photo": unsplash_photo}), landscapes_only=st.booleans(), quality_gate=st.booleans()
)
def test_unsplash_returns_a_publishable_artwork_or_runs_out(api, landscapes_only, quality_gate):
    _run(fetch.fetch_unsplash, api, "unsplash", landscapes_only, quality_gate)


# --- The validators on their own -------------------------------------------------


@given(value=json_values, default=st.sampled_from(["", "Untitled", "Unknown artist"]))
def test_text_always_returns_encodable_text(value, default):
    text = fetch._text(value, default)
    assert isinstance(text, str)
    text.encode("utf-8")
    assert text == text.strip() or text == default
    if not isinstance(value, str | int | float) or isinstance(value, bool):
        assert text == default
    if isinstance(value, str) and text != default:
        # Plain display text: one space between words and no controls.
        assert "  " not in text and not any(c.isspace() and c != " " for c in text)
        assert not any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in text)


@given(value=st.one_of(url_text, json_values))
def test_http_url_accepts_only_what_requests_can_fetch(value):
    try:
        url = fetch._http_url(value, "url")
    except fetch.UnusableRecord:
        return
    assert isinstance(value, str) and url == value.strip()
    prepared = requests.Request("GET", url).prepare()
    assert prepared.url is not None and prepared.url.startswith(("https://", "http://"))


@given(value=json_values)
def test_object_id_is_a_plain_non_negative_integer_or_unusable(value):
    try:
        object_id = fetch._object_id(value, "id")
    except fetch.UnusableRecord:
        return
    assert type(object_id) is int and object_id >= 0
    assert str(object_id).isascii() and str(object_id).isdigit()


@given(first=awkward_text, word=st.sampled_from(["nude", "Bathers", "VENUS", "odalisque"]), last=awkward_text)
def test_title_filters_never_raise_and_catch_a_blocked_word_anywhere(first, word, last):
    for text in (first, last, first + last):
        assert isinstance(fetch.is_safe_title(text), bool)
        assert isinstance(fetch.is_preferred_subject(text), bool)
        assert isinstance(fetch.is_landscape(text), bool)
    assert not fetch.is_safe_title(f"{first} {word} {last}")
    assert not fetch.is_safe_title(f"{first}\n({word})-{last}")


@given(attempt=st.integers(min_value=0, max_value=fetch.MAX_ATTEMPTS))
def test_retry_delay_is_positive_and_capped(attempt):
    delay = fetch._retry_delay(attempt)
    assert 0 < delay <= fetch.RETRY_BACKOFF_MAX_SEC


# --- The fallback chain -----------------------------------------------------------

_OUTCOMES = st.sampled_from(
    [
        "ok",
        RuntimeError("Failed to fetch from X after 10 attempts"),
        KeyError("urls"),
        TypeError("NoneType"),
        AttributeError("get"),
        ValueError("bad"),
        ZeroDivisionError(),
        requests.ConnectionError("down"),
        UnicodeEncodeError("utf-8", "\ud83d", 0, 1, "surrogates not allowed"),
        OSError("disk"),
    ]
)


@given(
    source=st.sampled_from(["met", "artic", "unsplash"]),
    outcomes=st.fixed_dictionaries({"met": _OUTCOMES, "artic": _OUTCOMES, "unsplash": _OUTCOMES}),
    fallback=st.booleans(),
    emergency=st.booleans(),
)
def test_fetch_artwork_tries_its_chain_in_order_and_fails_only_with_runtime_error(
    source,
    outcomes,
    fallback,
    emergency,
):
    def art(name: str) -> fetch.Artwork:
        return fetch.Artwork(
            title="T", artist="A", date="", source=name, source_url="https://x.example/1", image_bytes=b"jpeg"
        )

    fetchers = {
        name: MagicMock(**({"return_value": art(name)} if outcome == "ok" else {"side_effect": outcome}))
        for name, outcome in outcomes.items()
    }
    chain = [source]
    if fallback:
        chain += [s for s in ("met", "artic") if s != source]
        if emergency and source != "unsplash":
            chain.append("unsplash")
    winner = next((name for name in chain if outcomes[name] == "ok"), None)

    with patch.dict(fetch._FETCHERS, fetchers):
        if winner is None:
            with pytest.raises(RuntimeError, match="Every source failed") as failure:
                fetch.fetch_artwork(source, fallback=fallback, emergency_fallback=emergency)
            for name in chain:
                assert f"{name}: " in str(failure.value)
        else:
            assert (
                fetch.fetch_artwork(source, fallback=fallback, emergency_fallback=emergency).source == winner
            )

    tried = chain if winner is None else chain[: chain.index(winner) + 1]
    for name, fetcher in fetchers.items():
        assert fetcher.call_count == (1 if name in tried else 0), name
