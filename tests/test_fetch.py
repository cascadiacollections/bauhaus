"""Tests for fetch.py — title filtering and Artwork dataclass."""

import json
from io import BytesIO
from typing import Any
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlsplit

import numpy as np
import pytest
import requests
from PIL import Image

import fetch
from fetch import (
    _FETCHERS,
    Artwork,
    fetch_artwork,
    is_landscape,
    is_preferred_subject,
    is_safe_title,
)

# --- is_safe_title ---

class TestIsSafeTitle:
    def test_clean_title(self):
        assert is_safe_title("Wheat Field with Cypresses") is True

    def test_clean_landscape(self):
        assert is_safe_title("View of the Grand Canal") is True

    def test_blocks_nude(self):
        assert is_safe_title("Reclining Nude") is False

    def test_blocks_bathers(self):
        assert is_safe_title("The Bathers") is False

    def test_blocks_odalisque(self):
        assert is_safe_title("Grande Odalisque") is False

    def test_blocks_venus(self):
        assert is_safe_title("The Birth of Venus") is False

    def test_blocks_nymph(self):
        assert is_safe_title("Nymphs and Satyr") is False

    def test_case_insensitive(self):
        assert is_safe_title("NUDE DESCENDING A STAIRCASE") is False

    def test_empty_string(self):
        assert is_safe_title("") is True

    def test_partial_word_no_match(self):
        # "minute" contains "nude" substring but \b boundary should prevent match
        assert is_safe_title("A Minute of Silence") is True


# --- is_preferred_subject ---

class TestIsPreferredSubject:
    def test_landscape_passes(self):
        assert is_preferred_subject("View of the Seine") is True

    def test_blocks_portrait(self):
        assert is_preferred_subject("Portrait of a Lady") is False

    def test_blocks_self_portrait(self):
        assert is_preferred_subject("Self-Portrait with Straw Hat") is False

    def test_blocks_bust(self):
        assert is_preferred_subject("Bust of Voltaire") is False

    def test_blocks_small_object(self):
        assert is_preferred_subject("Silver Teapot") is False

    def test_blocks_armor(self):
        assert is_preferred_subject("Suit of Armor") is False

    def test_empty_string(self):
        assert is_preferred_subject("") is True


# --- is_landscape ---

class TestIsLandscape:
    def test_landscape_keyword(self):
        assert is_landscape("Italian Landscape with Bridge") is True

    def test_seascape_keyword(self):
        assert is_landscape("Seascape at Sunset") is True

    def test_mountain(self):
        assert is_landscape("View of Mountain and Valley") is True

    def test_sunset(self):
        assert is_landscape("Sunset on the River") is True

    def test_forest(self):
        assert is_landscape("Path Through the Forest") is True

    def test_not_landscape(self):
        assert is_landscape("The Dance Class") is False

    def test_still_life_not_landscape(self):
        assert is_landscape("Still Life with Fruit") is False

    def test_empty_string(self):
        assert is_landscape("") is False


# --- Artwork.to_metadata ---

class TestArtworkToMetadata:
    def _make_artwork(self, source: str = "met", **kwargs) -> Artwork:
        defaults: dict[str, Any] = dict(
            title="Wheat Field with Cypresses",
            artist="Vincent van Gogh",
            date="1889",
            source=source,
            source_url="https://www.metmuseum.org/art/collection/search/436535",
            image_bytes=b"\xff\xd8\xff\xe0fake-jpeg",
            photographer="",
            photographer_url="",
        )
        defaults.update(kwargs)
        return Artwork(**defaults)

    def test_returns_dict(self):
        meta = self._make_artwork().to_metadata()
        assert isinstance(meta, dict)

    def test_excludes_image_bytes(self):
        meta = self._make_artwork().to_metadata()
        assert "image_bytes" not in meta

    def test_met_license_cc0(self):
        meta = self._make_artwork(source="met").to_metadata()
        assert meta["license"] == "CC0-1.0"
        assert meta["license_url"] == "https://creativecommons.org/publicdomain/zero/1.0/"

    def test_artic_license_cc0(self):
        meta = self._make_artwork(source="artic").to_metadata()
        assert meta["license"] == "CC0-1.0"

    def test_unsplash_license(self):
        meta = self._make_artwork(source="unsplash").to_metadata()
        assert meta["license"] == "Unsplash License"

    def test_unsplash_license_url(self):
        meta = self._make_artwork(source="unsplash").to_metadata()
        assert meta["license_url"] == "https://unsplash.com/license"

    def test_photographer_in_metadata(self):
        meta = self._make_artwork(
            source="unsplash",
            photographer="Jane Doe",
            photographer_url="https://unsplash.com/@janedoe",
        ).to_metadata()
        assert meta["photographer"] == "Jane Doe"
        assert meta["photographer_url"] == "https://unsplash.com/@janedoe"

    def test_preserves_fields(self):
        meta = self._make_artwork().to_metadata()
        assert meta["title"] == "Wheat Field with Cypresses"
        assert meta["artist"] == "Vincent van Gogh"
        assert meta["date"] == "1889"
        assert meta["source"] == "met"
        assert meta["source_url"] == "https://www.metmuseum.org/art/collection/search/436535"
        assert meta["content_type"] == "image/jpeg"


# --- fetch_artwork source registration ---

class TestFetchArtworkSources:
    def test_all_sources_registered(self):
        """Every documented source resolves to a fetcher.

        Asserts against the registry rather than calling fetch_artwork(): the
        previous version called it for real — up to 10 live HTTP requests per
        source, from CI — inside `except (RuntimeError, Exception)`, which
        swallows the very ValueError it claimed to be checking for and so could
        not fail for its stated reason.
        """
        assert set(_FETCHERS) == {"unsplash", "met", "artic"}
        for fetcher in _FETCHERS.values():
            assert callable(fetcher)

    def test_unknown_source_raises(self):
        import pytest
        with pytest.raises(ValueError, match="Unknown source"):
            fetch_artwork("invalid_source")


# --- _check_quality orientation gate ---

class TestCheckQualityOrientation:
    """The museum APIs have no orientation filter, so _check_quality is where
    portrait-format artwork is kept out of the landscape-only pipeline."""

    @staticmethod
    def _jpeg(width: int, height: int) -> bytes:
        from io import BytesIO

        from PIL import Image, ImageDraw

        img = Image.new("RGB", (width, height), (255, 255, 255))
        draw = ImageDraw.Draw(img)
        for i in range(0, width, 10):
            draw.line([(i, 0), (i, height)], fill=(0, 0, 0), width=2)
        for j in range(0, height, 10):
            draw.line([(0, j), (width, j)], fill=(0, 0, 0), width=2)
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=95)
        return buf.getvalue()

    def test_portrait_allowed_when_orientation_not_required(self):
        from fetch import _check_quality

        passed, _ = _check_quality(self._jpeg(600, 900))
        assert passed is True

    def test_portrait_rejected_when_landscape_required(self):
        from fetch import _check_quality

        passed, reason = _check_quality(self._jpeg(600, 900), landscape_orientation=True)
        assert passed is False
        assert "aspect ratio" in reason

    def test_landscape_accepted_when_landscape_required(self):
        from fetch import _check_quality

        passed, reason = _check_quality(self._jpeg(1200, 800), landscape_orientation=True)
        assert passed is True
        assert reason == ""

    def test_undecodable_bytes_rejected(self):
        from fetch import _check_quality

        passed, reason = _check_quality(b"not an image", landscape_orientation=True)
        assert passed is False
        assert "decode" in reason


class TestRetryBackoff:
    """Network retries back off; content rejections do not.

    Without a delay a source that is down absorbed all ten attempts in about
    two seconds, so the retry loop gave the upstream no chance to recover.
    """

    def test_delay_grows_with_attempt(self):
        with patch("fetch.random.random", return_value=1.0):
            delays = [fetch._retry_delay(i) for i in range(4)]
        assert delays == sorted(delays)
        assert delays[0] < delays[-1]

    def test_delay_is_capped(self):
        with patch("fetch.random.random", return_value=1.0):
            assert fetch._retry_delay(50) <= fetch.RETRY_BACKOFF_MAX_SEC

    def test_delay_is_jittered(self):
        """Jitter keeps a shared outage from resynchronising every retry."""
        with patch("fetch.random.random", return_value=0.0):
            low = fetch._retry_delay(3)
        with patch("fetch.random.random", return_value=1.0):
            high = fetch._retry_delay(3)
        assert low < high

    def test_no_sleep_after_the_final_attempt(self):
        """The last failure raises immediately — nothing left to wait for."""
        with patch("fetch.time.sleep") as sleep:
            fetch._sleep_before_retry(fetch.MAX_ATTEMPTS - 1)
        assert sleep.call_count == 0

    def test_sleeps_between_earlier_attempts(self):
        with patch("fetch.time.sleep") as sleep:
            fetch._sleep_before_retry(0)
        assert sleep.call_count == 1
        assert sleep.call_args.args[0] > 0

    def test_network_failure_backs_off_then_raises(self):
        """Ten failed attempts, nine waits, one clean RuntimeError."""
        with patch("fetch._get", side_effect=requests.RequestException("down")), \
             patch("fetch.time.sleep") as sleep, \
             pytest.raises(RuntimeError, match="after 10 attempts"):
            fetch.fetch_met()
        assert sleep.call_count == fetch.MAX_ATTEMPTS - 1

    def test_content_rejection_does_not_sleep(self):
        """An empty search result is not an outage — retry straight away."""
        empty = MagicMock()
        empty.json.return_value = {"objectIDs": []}
        with patch("fetch._get", return_value=empty), \
             patch("fetch.time.sleep") as sleep, \
             pytest.raises(RuntimeError):
            fetch.fetch_met()
        assert sleep.call_count == 0


class TestMetSearch:
    """The Met retired v1/search on 2026-10-01; v1.1 is paginated."""

    def test_uses_paginated_v1_1_search_at_random_offset(self):
        search = MagicMock()
        search.json.return_value = {"total": 900, "objectIDs": [42]}
        with patch("fetch._get", side_effect=[search, search, requests.RequestException("stop")]) as get, \
             patch("fetch.random.randrange", return_value=617), \
             patch("fetch.MAX_ATTEMPTS", 1), \
             pytest.raises(RuntimeError):
            fetch.fetch_met()
        count_call, page_call, object_call = get.call_args_list
        assert count_call.args[0].endswith("/public/collection/v1.1/search")
        assert count_call.kwargs["params"]["limit"] == 1
        assert page_call.kwargs["params"]["offset"] == 617
        assert object_call.args[0].endswith("/v1/objects/42")


class TestArticRequests:
    def test_iiif_request_avoids_url_in_user_agent_and_caps_width(self):
        listing = MagicMock()
        listing.json.return_value = {"data": [{
            "is_public_domain": True, "id": 1, "title": "River Landscape", "image_id": "abc",
            "artwork_type_title": "Painting",
        }]}
        with patch("fetch._get", side_effect=[listing, requests.RequestException("stop")]) as get, \
             patch("fetch.MAX_ATTEMPTS", 1), \
             pytest.raises(RuntimeError):
            fetch.fetch_artic()
        iiif_call = get.call_args_list[1]
        assert iiif_call.args[0].endswith("/abc/full/843,/0/default.jpg")
        headers = iiif_call.kwargs["headers"]
        assert "http" not in headers["User-Agent"]
        assert headers["AIC-User-Agent"] == fetch.USER_AGENT

    def test_queries_the_public_domain_search_not_the_listing(self):
        """/api/v1/artworks ignores ?is_public_domain=true; half of what it pages through is in copyright."""
        with patch("fetch._get", side_effect=requests.RequestException("stop")) as get, \
             patch("fetch.random.randint", return_value=fetch.AIC_SEARCH_WINDOW), \
             patch("fetch.MAX_ATTEMPTS", 1), \
             pytest.raises(RuntimeError):
            fetch.fetch_artic()
        call = get.call_args_list[0]
        assert call.args[0] == "https://api.artic.edu/api/v1/artworks/search"
        params = call.kwargs["params"]
        assert params["query[term][is_public_domain]"] == "true"
        assert "is_public_domain" in params["fields"].split(",")
        # The search refuses to page past its first 1000 results (HTTP 403).
        assert params["limit"] * params["page"] <= 1000
        assert params["q"] in fetch.LANDSCAPE_QUERIES


class TestPublicDomainOnly:
    """A record is published as CC0-1.0 only when it says, as JSON true, that it is public domain.

    Neither museum's search filters on it: the Met's v1.1 search returns the
    same total with isPublicDomain=true, =false or without it, and AIC's
    listing ignored is_public_domain=true. A copyrighted work drawn from either
    went out with license CC0-1.0.
    """

    NOT_PUBLIC_DOMAIN = (False, None, "true", 1, [True], {"value": True})

    def test_aic_copyrighted_record_is_skipped_before_its_image_is_downloaded(self):
        responses = []
        for flag in self.NOT_PUBLIC_DOMAIN:
            item = {"id": 9, "title": "Harbor", "image_id": "abc", "is_public_domain": flag}
            responses.append(_resp({"data": [item]}))
        responses.append(_resp({"data": [{"id": 8, "title": "Harbor", "image_id": "abc"}]}))  # flag missing
        responses += TestMalformedRecords._aic(
            {"is_public_domain": True, "id": 2, "title": "Harbor", "image_id": "abc"},
        )
        with patch("fetch._get", side_effect=responses) as get, patch("fetch.time.sleep") as sleep:
            art = fetch.fetch_artic(quality_gate=False)
        assert art.source_url == "https://www.artic.edu/artworks/2"
        assert art.to_metadata()["license"] == "CC0-1.0"
        assert get.call_count == len(responses)
        assert sum("/iiif/" in str(c.args[0]) for c in get.call_args_list) == 1
        assert sleep.call_count == 0  # a content rejection, not a network failure

    def test_met_copyrighted_record_is_skipped_before_its_image_is_downloaded(self):
        search = _resp({"total": 1, "objectIDs": [7]})
        responses = []
        for flag in self.NOT_PUBLIC_DOMAIN:
            obj = {"title": "River", "primaryImage": "https://images.example/7.jpg", "isPublicDomain": flag}
            responses += [search, search, _resp(obj)]
        responses += [search, search, _resp({"title": "River", "primaryImage": "https://images.example/7.jpg"})]
        responses += TestMalformedRecords._met(
            {"isPublicDomain": True, "title": "Lake", "primaryImage": "https://images.example/8.jpg"},
        )
        with patch("fetch._get", side_effect=responses) as get, patch("fetch.time.sleep") as sleep:
            art = fetch.fetch_met(quality_gate=False)
        assert art.title == "Lake"
        assert art.to_metadata()["license"] == "CC0-1.0"
        assert [str(c.args[0]) for c in get.call_args_list].count("https://images.example/7.jpg") == 0
        assert sleep.call_count == 0

    def test_a_source_of_only_copyrighted_records_runs_out(self):
        item = {"id": 1, "title": "Harbor", "image_id": "abc", "is_public_domain": False}
        listing = _resp({"data": [item]})
        with patch("fetch._get", return_value=listing), \
             pytest.raises(RuntimeError, match="candidate artworks were rejected"):
            fetch.fetch_artic(quality_gate=False)


class TestLandscapeOrientation:
    """A portrait stored sideways must not pass the landscape gate.

    Phone and some camera JPEGs keep a landscape raster and an Orientation
    tag. Scoring the raster publishes that portrait as a wallpaper, and once
    the tag is dropped from the public JPEG the pixels are what the viewer
    sees.
    """

    @staticmethod
    def _noisy_jpeg(orientation: int | None) -> bytes:
        rng = np.random.default_rng(0)
        # Height, width: a landscape raster. Orientation 6 displays it as a portrait.
        arr = rng.integers(0, 256, (800, 1200, 3), dtype=np.uint8)
        img = Image.fromarray(arr, "RGB")
        buf = BytesIO()
        if orientation is None:
            img.save(buf, format="JPEG", quality=95)
        else:
            exif = img.getexif()
            exif[0x0112] = orientation
            img.save(buf, format="JPEG", quality=95, exif=exif.tobytes())
        return buf.getvalue()

    def test_orientation_6_is_rejected_as_portrait(self):
        passed, reason = fetch._check_quality(
            self._noisy_jpeg(6), landscape_orientation=True,
        )
        assert not passed
        assert "800:1200" in reason

    def test_same_raster_without_orientation_passes(self):
        passed, reason = fetch._check_quality(
            self._noisy_jpeg(None), landscape_orientation=True,
        )
        assert passed, reason


class TestBudgets:
    """Network failures and content rejections draw on separate budgets.

    One shared counter of ten meant a healthy source offering ten portrait
    paintings in a row looked exactly like a source that was down, and the run
    died having never seen a network error — which is how 2026-08-31 ended with
    no artwork published.
    """

    @staticmethod
    def _rejected_candidate() -> MagicMock:
        """A Met search hit whose title the subject filter always rejects."""
        resp = MagicMock()
        resp.json.side_effect = lambda: {
            "total": 1,
            "objectIDs": [1],
            "title": "Portrait of a Lady",
            "isPublicDomain": True,
            "primaryImage": "https://example.invalid/x.jpg",
        }
        return resp

    def test_candidate_budget_exceeds_network_budget(self):
        assert fetch.MAX_CANDIDATES > fetch.MAX_ATTEMPTS

    def test_content_rejections_get_their_own_budget(self):
        """Rejected candidates are tried MAX_CANDIDATES times, not ten."""
        with patch("fetch._get", return_value=self._rejected_candidate()) as get, \
             patch("fetch.time.sleep") as sleep, \
             pytest.raises(RuntimeError, match="candidate artworks were rejected"):
            fetch.fetch_met()
        assert sleep.call_count == 0
        # Three calls per candidate: the search total, the search at a random
        # offset, then the object lookup.
        assert get.call_count == fetch.MAX_CANDIDATES * 3

    def test_network_exhaustion_still_reports_attempts(self):
        """An outage stops at MAX_ATTEMPTS rather than burning every candidate."""
        with patch("fetch._get", side_effect=requests.RequestException("down")), \
             patch("fetch.time.sleep"), \
             pytest.raises(RuntimeError, match=f"after {fetch.MAX_ATTEMPTS} attempts"):
            fetch.fetch_artic()

    def test_network_failures_do_not_spend_candidate_attempts(self):
        """A blip between rejections must not shorten the candidate budget.

        candidates += 1 runs at the top of every iteration, including the
        ones that raise. Without giving that increment back, three transport
        failures and twenty-two rejections hit the candidate cap and the
        source is abandoned with candidate attempts still unused.
        """
        calls = {"n": 0}

        def flaky(*_args, **_kwargs):
            calls["n"] += 1
            if calls["n"] <= 3:
                raise requests.RequestException("blip")
            return self._rejected_candidate()

        with patch("fetch._get", side_effect=flaky), \
             patch("fetch.time.sleep") as sleep, \
             pytest.raises(RuntimeError, match="candidate artworks were rejected"):
            fetch.fetch_met()
        assert sleep.call_count == 3
        assert calls["n"] == 3 + fetch.MAX_CANDIDATES * 3


class TestSourceFallback:
    """A source that comes up empty must not cost the day its artwork."""

    @staticmethod
    def _artwork(source: str) -> Artwork:
        return Artwork(
            title="Landscape", artist="Anon", date="1880",
            source=source, source_url="https://example.invalid/1",
            image_bytes=b"jpeg",
        )

    def test_falls_back_to_the_other_cc0_source(self):
        artic = MagicMock(return_value=self._artwork("artic"))
        met = MagicMock(side_effect=RuntimeError("Failed to fetch from Met Museum"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}):
            result = fetch_artwork("met")
        assert result.source == "artic"
        assert met.call_count == 1

    def test_no_fallback_when_the_first_source_works(self):
        artic = MagicMock()
        met = MagicMock(return_value=self._artwork("met"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}):
            assert fetch_artwork("met").source == "met"
        assert artic.call_count == 0

    def test_unsplash_is_never_a_fallback_target(self):
        """Its licence is not CC0 and it needs a key that may not be set."""
        assert "unsplash" not in fetch.CC0_SOURCES

    def test_unsplash_falls_back_to_cc0_sources(self):
        unsplash = MagicMock(side_effect=RuntimeError("no key"))
        met = MagicMock(return_value=self._artwork("met"))
        with patch.dict(fetch._FETCHERS, {"unsplash": unsplash, "met": met}):
            assert fetch_artwork("unsplash").source == "met"

    def test_fallback_can_be_disabled(self):
        met = MagicMock(side_effect=RuntimeError("empty"))
        artic = MagicMock()
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}), \
             pytest.raises(RuntimeError, match="empty"):
            fetch_artwork("met", fallback=False)
        assert artic.call_count == 0

    def test_emergency_fallback_respects_disabled_cc0_fallback(self):
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(return_value=self._artwork("artic"))
        unsplash = MagicMock(return_value=self._artwork("unsplash"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic, "unsplash": unsplash}):
            with pytest.raises(RuntimeError, match="met is down"):
                fetch_artwork("met", fallback=False, emergency_fallback=True)
        assert artic.call_count == 0
        assert unsplash.call_count == 0

    def test_every_source_failing_names_them_all(self):
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(side_effect=RuntimeError("aic is down"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}), \
             pytest.raises(RuntimeError) as exc:
            fetch_artwork("met")
        assert "met is down" in str(exc.value)
        assert "aic is down" in str(exc.value)

    def test_unknown_source_still_raises_before_any_fetch(self):
        with pytest.raises(ValueError, match="Unknown source"):
            fetch_artwork("museum-of-nowhere")

    def test_emergency_fallback_off_by_default(self):
        """Both CC0 sources down must not reach for Unsplash unless asked."""
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(side_effect=RuntimeError("aic is down"))
        unsplash = MagicMock(return_value=self._artwork("unsplash"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic, "unsplash": unsplash}), \
             pytest.raises(RuntimeError):
            fetch_artwork("met")
        assert unsplash.call_count == 0

    def test_emergency_fallback_tried_after_both_cc0_sources_fail(self):
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(side_effect=RuntimeError("aic is down"))
        unsplash = MagicMock(return_value=self._artwork("unsplash"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic, "unsplash": unsplash}):
            result = fetch_artwork("met", emergency_fallback=True)
        assert result.source == "unsplash"
        assert met.call_count == 1
        assert artic.call_count == 1

    def test_emergency_fallback_not_needed_when_a_cc0_source_works(self):
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(return_value=self._artwork("artic"))
        unsplash = MagicMock()
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic, "unsplash": unsplash}):
            result = fetch_artwork("met", emergency_fallback=True)
        assert result.source == "artic"
        assert unsplash.call_count == 0

    def test_emergency_fallback_error_surfaces_when_everything_fails(self):
        met = MagicMock(side_effect=RuntimeError("met is down"))
        artic = MagicMock(side_effect=RuntimeError("aic is down"))
        unsplash = MagicMock(side_effect=RuntimeError("no key"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic, "unsplash": unsplash}), \
             pytest.raises(RuntimeError) as exc:
            fetch_artwork("met", emergency_fallback=True)
        assert "no key" in str(exc.value)

    def test_emergency_fallback_is_a_noop_when_source_is_already_unsplash(self):
        unsplash = MagicMock(side_effect=RuntimeError("no key"))
        met = MagicMock(return_value=self._artwork("met"))
        artic = MagicMock(side_effect=RuntimeError("aic is down"))
        with patch.dict(fetch._FETCHERS, {"unsplash": unsplash, "met": met, "artic": artic}):
            result = fetch_artwork("unsplash", emergency_fallback=True)
        assert result.source == "met"
        assert unsplash.call_count == 1


def _tiny_jpeg() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (8, 8), (40, 90, 140)).save(buf, format="JPEG")
    return buf.getvalue()


def _resp(payload: Any = None, content: bytes = b"") -> MagicMock:
    """A response whose .json() returns ``payload`` and whose body is ``content``."""
    resp = MagicMock()
    resp.json.return_value = payload
    resp.content = content
    resp.headers = {"Content-Type": "image/jpeg"}
    return resp


class TestMalformedRecords:
    """A malformed museum record is normalised or skipped, never a crash.

    Neither API has been seen doing most of this, but AIC does send null
    titles and dates. Before validation a null or non-string title reached
    the NSFW regex and raised TypeError, which fetch_artwork did not catch, so
    the run died instead of trying the other museum.
    """

    @staticmethod
    def _met(obj: Any, image: bytes | None = None) -> list[MagicMock]:
        """The four responses one Met candidate consumes: total, page, object, image."""
        search = _resp({"total": 1, "objectIDs": [7]})
        return [search, search, _resp(obj), _resp(content=image if image is not None else _tiny_jpeg())]

    @staticmethod
    def _aic(item: Any, image: bytes | None = None) -> list[MagicMock]:
        """The two responses one AIC candidate consumes: listing, IIIF image."""
        return [_resp({"data": [item]}), _resp(content=image if image is not None else _tiny_jpeg())]

    def test_met_null_title_and_date_are_normalised(self):
        obj = {"isPublicDomain": True, "title": None, "primaryImage": "https://images.example/7.jpg",
               "artistDisplayName": None, "objectDate": None}
        with patch("fetch._get", side_effect=self._met(obj)):
            art = fetch.fetch_met(quality_gate=False)
        assert art.title == "Untitled"
        assert art.artist == "Unknown artist"
        assert art.date == ""
        assert art.source_url.endswith("/7")

    def test_aic_null_title_and_date_are_normalised(self):
        item = {"is_public_domain": True, "id": 3, "title": None, "artist_title": None, "date_display": None,
                "image_id": "abc-123", "artwork_type_title": None}
        with patch("fetch._get", side_effect=self._aic(item)):
            art = fetch.fetch_artic(quality_gate=False)
        assert art.title == "Untitled"
        assert art.artist == "Unknown artist"
        assert art.date == ""
        assert art.source_url == "https://www.artic.edu/artworks/3"

    def test_blank_title_is_untitled(self):
        item = {"is_public_domain": True, "id": 3, "title": "   ", "image_id": "abc"}
        with patch("fetch._get", side_effect=self._aic(item)):
            assert fetch.fetch_artic(quality_gate=False).title == "Untitled"

    def test_wrong_typed_optional_fields_are_normalised(self):
        obj = {"isPublicDomain": True, "title": {"en": "River"}, "primaryImage": "https://images.example/7.jpg",
               "artistDisplayName": ["A", "B"], "objectDate": 1889}
        with patch("fetch._get", side_effect=self._met(obj)):
            art = fetch.fetch_met(quality_gate=False)
        assert art.title == "Untitled"
        assert art.artist == "Unknown artist"
        assert art.date == "1889"

    def test_met_record_without_usable_image_url_is_skipped(self):
        """Missing, null, non-string and non-http image URLs are all unusable."""
        good = {"isPublicDomain": True, "title": "River", "primaryImage": "https://images.example/7.jpg"}
        search = _resp({"total": 1, "objectIDs": [7]})
        responses = []
        pd = {"isPublicDomain": True}
        for bad in ({**pd, "title": "River"}, {**pd, "primaryImage": None}, {**pd, "primaryImage": 42},
                    {**pd, "primaryImage": "file:///etc/passwd"}):
            responses += [search, search, _resp(bad)]
        responses += self._met(good)
        with patch("fetch._get", side_effect=responses) as get, \
             patch("fetch.time.sleep") as sleep:
            art = fetch.fetch_met(quality_gate=False)
        assert art.title == "River"
        assert sleep.call_count == 0  # content rejections, not network failures
        assert all("passwd" not in str(c.args[0]) for c in get.call_args_list)

    def test_aic_record_without_usable_image_id_is_skipped(self):
        responses = []
        pd = {"is_public_domain": True}
        for bad in ({**pd, "id": 1, "image_id": None}, {**pd, "id": 1}, {**pd, "id": 1, "image_id": 99},
                    {**pd, "id": 1, "image_id": "../../evil"}):
            responses.append(_resp({"data": [bad]}))
        responses += self._aic({"is_public_domain": True, "id": 2, "title": "Harbor", "image_id": "good-id"})
        with patch("fetch._get", side_effect=responses) as get:
            art = fetch.fetch_artic(quality_gate=False)
        assert art.title == "Harbor"
        assert all("evil" not in str(c.args[0]) for c in get.call_args_list)

    def test_wrong_typed_required_fields_are_skipped(self):
        """Structure the parser cannot trust is a skipped candidate, not a crash."""
        responses = [
            _resp(["not", "an", "object"]),          # listing is not an object
            _resp({"data": {"id": 1}}),              # data is not a list
            _resp({"data": ["not-an-object"]}),      # item is not an object
            _resp({"data": [{"is_public_domain": True, "id": "1", "image_id": "abc"}]}),  # id is not an int
            _resp({"data": [{"is_public_domain": True, "id": True, "image_id": "abc"}]}),  # bool is not an id
        ]
        responses += self._aic({"is_public_domain": True, "id": 2, "title": "Harbor", "image_id": "abc"})
        with patch("fetch._get", side_effect=responses):
            assert fetch.fetch_artic(quality_gate=False).source_url.endswith("/2")

    def test_met_wrong_typed_search_is_skipped(self):
        responses = [_resp({"total": "lots"}),
                     _resp({"total": 1}), _resp({"total": 1, "objectIDs": ["x/../1"]})]
        responses += self._met({"isPublicDomain": True, "title": "River", "primaryImage": "https://images.example/7.jpg"})
        with patch("fetch._get", side_effect=responses):
            assert fetch.fetch_met(quality_gate=False).title == "River"

    def test_empty_or_undecodable_image_is_skipped_without_quality_gate(self):
        """The quality gate is optional; a broken image never is."""
        item = {"is_public_domain": True, "id": 2, "title": "Harbor", "image_id": "abc"}
        responses = self._aic(item, image=b"") + self._aic(item, image=b"<html>") + self._aic(item)
        with patch("fetch._get", side_effect=responses) as get:
            art = fetch.fetch_artic(quality_gate=False)
        assert art.image_bytes == _tiny_jpeg()
        assert get.call_count == 6

    def test_source_that_only_sends_malformed_records_runs_out(self):
        no_image = {"is_public_domain": True, "id": 1, "image_id": None}
        with patch("fetch._get", return_value=_resp({"data": [no_image]})), \
             pytest.raises(RuntimeError, match="candidate artworks were rejected"):
            fetch.fetch_artic(quality_gate=False)


class TestUnsplashRecords:
    """Unsplash titles and credits are published as written."""

    @staticmethod
    def _unsplash(photo: dict) -> list[MagicMock]:
        """The two responses one Unsplash candidate consumes: photo, image."""
        record = {"urls": {"raw": "https://images.unsplash.example/p?ixid=1"},
                  "links": {"html": "https://unsplash.com/photos/p"}, **photo}
        return [_resp(record), _resp(content=_tiny_jpeg())]

    def _fetch(self, photo: dict) -> fetch.Artwork:
        with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
                patch("fetch._get", side_effect=self._unsplash(photo)):
            return fetch.fetch_unsplash(quality_gate=False)

    def test_title_keeps_its_own_capitals(self):
        """str.capitalize() lowercased every proper noun after the first letter."""
        art = self._fetch({"description": "View of Mount Rainier from Seattle",
                           "user": {"name": "Jane Doe"}})
        assert art.title == "View of Mount Rainier from Seattle"

    def test_lowercase_alt_description_gets_a_capital_first_letter(self):
        art = self._fetch({"alt_description": "a lake below Mount Hood",
                           "user": {"name": "Jane Doe"}})
        assert art.title == "A lake below Mount Hood"

    def test_null_photographer_name_is_not_published_as_null(self):
        art = self._fetch({"description": "Lake", "user": {"name": None, "links": None}})
        # The museums' wording: clients saw "Unknown" for Unsplash, "Unknown artist" otherwise.
        assert art.artist == fetch.UNKNOWN_ARTIST
        assert art.photographer == ""
        assert art.photographer_url == ""

    def test_unusable_photo_records_are_skipped(self):
        """Each of these escaped fetch_unsplash as TypeError, KeyError or
        AttributeError — or, for the last two, was published with a
        source_url of None — and cost the whole source instead of a candidate."""
        raw = {"raw": "https://images.unsplash.example/p?ixid=1"}
        html = {"html": "https://unsplash.com/photos/p"}
        unusable = [
            0,
            ["not", "an", "object"],
            {"links": html},
            {"urls": None, "links": html},
            {"urls": {"raw": None}, "links": html},
            {"urls": {"raw": "file:///etc/passwd"}, "links": html},
            {"urls": raw},
            {"urls": raw, "links": {"html": None}},
        ]
        responses = [_resp(record) for record in unusable] + self._unsplash({"description": "Lake"})
        with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
                patch("fetch._get", side_effect=responses) as get, \
                patch("fetch.time.sleep") as sleep:
            art = fetch.fetch_unsplash(quality_gate=False)
        assert art.title == "Lake"
        assert art.source_url == "https://unsplash.com/photos/p"
        assert get.call_count == len(unusable) + 2  # no image was requested for a skipped record
        assert sleep.call_count == 0  # content rejections, not network failures

    def test_wrong_typed_optional_fields_are_normalised(self):
        art = self._fetch({"description": 0, "alt_description": {"en": "Lake"}, "user": 0})
        assert art.title == "0"
        assert art.artist == fetch.UNKNOWN_ARTIST
        assert art.photographer_url == ""
        art = self._fetch({"description": ["Lake"], "user": {"name": 7, "links": "nope"}})
        assert art.title == "Untitled"
        assert art.artist == "7"
        assert art.photographer_url == ""

    def test_undecodable_image_is_skipped_without_quality_gate(self):
        """Without the gate nothing looked at the bytes, and the run failed
        after the fetch, when the style transfer tried to open them."""
        photo = self._unsplash({"description": "Lake"})[0]
        responses = [photo, _resp(content=b""), photo, _resp(content=b"<html>"), photo,
                     _resp(content=_tiny_jpeg())]
        with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
                patch("fetch._get", side_effect=responses) as get:
            art = fetch.fetch_unsplash(quality_gate=False)
        assert art.image_bytes == _tiny_jpeg()
        assert get.call_count == 6

    def test_source_that_only_sends_malformed_records_runs_out(self):
        with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
                patch("fetch._get", return_value=_resp({"description": "Lake"})), \
                pytest.raises(RuntimeError, match="candidate artworks were rejected"):
            fetch.fetch_unsplash(quality_gate=False)


class TestFallbackOnSourceErrors:
    @staticmethod
    def _artwork(source: str) -> Artwork:
        return Artwork(title="Landscape", artist="Anon", date="1880", source=source,
                       source_url="https://example.invalid/1", image_bytes=b"jpeg")

    def test_one_source_raising_falls_back_to_the_other(self, capsys):
        met = MagicMock(side_effect=TypeError("expected string or bytes-like object"))
        artic = MagicMock(return_value=self._artwork("artic"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}):
            assert fetch_artwork("met").source == "artic"
        err = capsys.readouterr().err
        assert "met" in err and "TypeError" in err

    def test_unexpected_error_in_the_real_fetcher_falls_back(self):
        """A failure validation did not anticipate still costs only that source."""
        met_obj = _resp()
        met_obj.json.side_effect = KeyError("boom")
        search = _resp({"total": 1, "objectIDs": [7]})
        artic = MagicMock(return_value=self._artwork("artic"))
        with patch("fetch._get", side_effect=[search, search, met_obj]), \
             patch.dict(fetch._FETCHERS, {"artic": artic}):
            assert fetch_artwork("met").source == "artic"

    def test_both_sources_failing_fails_the_run_clearly(self):
        met = MagicMock(side_effect=KeyError("primaryImage"))
        artic = MagicMock(side_effect=RuntimeError("Failed to fetch from AIC after 10 attempts"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}), \
             pytest.raises(RuntimeError, match="Every source failed") as exc:
            fetch_artwork("met")
        assert "met: KeyError" in str(exc.value)
        assert "artic: Failed to fetch from AIC" in str(exc.value)

    def test_keyboard_interrupt_is_not_swallowed(self):
        met = MagicMock(side_effect=KeyboardInterrupt)
        artic = MagicMock(return_value=self._artwork("artic"))
        with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}), \
             pytest.raises(KeyboardInterrupt):
            fetch_artwork("met")

    def test_same_availability_gives_the_same_source(self):
        """Fallback order is fixed, so a given date and outage pick the same museum."""
        for _ in range(3):
            met = MagicMock(side_effect=ValueError("bad record"))
            artic = MagicMock(return_value=self._artwork("artic"))
            with patch.dict(fetch._FETCHERS, {"met": met, "artic": artic}):
                assert fetch_artwork("met").source == "artic"
            assert artic.call_count == 1


@pytest.mark.parametrize("url", ["https://", "HTTP://", "http://[oops/x.jpg", "https:///x.jpg"])
def test_http_url_without_a_host_is_unusable(url):
    with pytest.raises(fetch.UnusableRecord):
        fetch._http_url(url, "primaryImage")


@pytest.mark.parametrize("url", [
    "https://exa mple.com/7.jpg",
    "https://images.example:99999/7.jpg",
    "https://images.example:abc/7.jpg",
])
def test_http_url_that_requests_cannot_prepare_is_unusable(url):
    """urlsplit finds a host in each of these; requests raises InvalidURL."""
    with pytest.raises(fetch.UnusableRecord):
        fetch._http_url(url, "primaryImage")


def test_unrequestable_image_url_is_a_skipped_record_not_a_network_failure():
    search = _resp({"total": 1, "objectIDs": [7]})
    bad = _resp({"isPublicDomain": True, "title": "River", "primaryImage": "https://exa mple.com/7.jpg"})
    good = _resp({"isPublicDomain": True, "title": "Harbor", "primaryImage": "https://images.example/7.jpg"})
    responses = [search, search, bad, search, search, good, _resp(content=_tiny_jpeg())]
    with patch("fetch._get", side_effect=responses) as get, patch("fetch.time.sleep") as sleep:
        art = fetch.fetch_met(quality_gate=False)
    assert art.title == "Harbor"
    assert sleep.call_count == 0
    assert all("exa mple" not in str(c.args[0]) for c in get.call_args_list)


@pytest.mark.parametrize("url", [
    "https://images.example/7.jpg?ixid=1&w=3840",
    "HTTPS://IMAGES.EXAMPLE/7.JPG",
    "http://images.example/a b.jpg",
    "https://user:pw@images.example:8443/7.jpg",
    "https://[::1]/7.jpg",
    " https://xn--bcher-kva.example/7.jpg ",
])
def test_http_url_keeps_accepting_ordinary_urls(url):
    assert fetch._http_url(url, "primaryImage") == url.strip()


class TestCreditText:
    """Credits are published as plain text: what a reader should see, once.

    Each of these went into metadata.json as written, so the apps and the TV
    showed "&amp;" and "<i>", and the 2026-12-10 date kept an ideographic space.
    """

    @pytest.mark.parametrize(("raw", "expected"), [
        ("Rain &amp; Wind", "Rain & Wind"),
        ("Hokusai&#8217;s Wave", "Hokusai’s Wave"),
        ("Caf&#xE9; at Night", "Café at Night"),
        ("<i>The Harvesters</i>", "The Harvesters"),
        ("The <em>Kearsarge</em> at<br/>Boulogne", "The Kearsarge at Boulogne"),
        ('<span class="x">Yui</span>', "Yui"),
        ("&lt;i&gt;Yui&lt;/i&gt;", "Yui"),
        ("first edition\u3000printed in 1679", "first edition printed in 1679"),
        ("Claude Monet\nFrench, 1840\u20131926", "Claude Monet French, 1840\u20131926"),
        ("Lake\u00a0\u00a0Placid", "Lake Placid"),
        ("Lake\x00 \x1b[31mBlue", "Lake [31mBlue"),
        ("&nbsp;", "Untitled"),
        ("<i></i>", "Untitled"),
    ])
    def test_entities_markup_and_odd_whitespace_are_cleaned(self, raw, expected):
        assert fetch._text(raw, "Untitled") == expected

    @pytest.mark.parametrize("raw", [
        "AT&T Building", "Fish &chips", "&copy 1890", "<Untitled>", "1 < 2 > 0", "Room #5; Hall &",
    ])
    def test_text_that_only_looks_like_markup_is_kept(self, raw):
        assert fetch._text(raw, "Untitled") == raw

    @pytest.mark.parametrize("raw", ["&#xD800;", "&#27;", "&#0;", "&#x110000;"])
    def test_a_decoded_entity_cannot_bring_back_a_surrogate_or_control(self, raw):
        text = fetch._text(f"Lake {raw}", "Untitled")
        text.encode("utf-8")
        assert not any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in text)


class TestUnpairedSurrogates:
    """A JSON escape such as "\\ud83d" decodes to half of a surrogate pair.

    json.loads accepts it, but the resulting str cannot be encoded as UTF-8,
    so the first print() of the title raised UnicodeEncodeError after the
    fetch had already succeeded.
    """

    def test_text_replaces_an_unpaired_surrogate(self):
        assert fetch._text(json.loads('"Lake \\ud83d"'), "Untitled") == "Lake \ufffd"
        assert fetch._text("\udc00", "Untitled") == "\ufffd"
        # A complete pair is an ordinary character and is left alone.
        assert fetch._text(json.loads('"Lake \\ud83d\\ude00"'), "Untitled") == "Lake \U0001f600"

    def test_fetched_title_artist_and_date_can_be_printed(self):
        obj = json.loads(
            '{"title": "Lake \\ud83d", "artistDisplayName": "\\udfff", "objectDate": "18\\ud800",'
            ' "primaryImage": "https://images.example/7.jpg", "isPublicDomain": true}'
        )
        search = _resp({"total": 1, "objectIDs": [7]})
        with patch("fetch._get", side_effect=[search, search, _resp(obj), _resp(content=_tiny_jpeg())]):
            art = fetch.fetch_met(quality_gate=False)
        for value in (art.title, art.artist, art.date):
            value.encode("utf-8")
        assert art.title == "Lake \ufffd"

    def test_url_with_an_unpaired_surrogate_is_unusable(self):
        with pytest.raises(fetch.UnusableRecord):
            fetch._http_url("https://unsplash.com/photos/\ud83d", "links.html")


class _StreamedResponse:
    """What the session returns for a stream=True GET: a body read in chunks."""

    def __init__(self, chunks: list[bytes], content_length: str | None = None, status: int = 200):
        self.chunks = chunks
        self.headers = {} if content_length is None else {"Content-Length": content_length}
        self.status_code = status
        self.read = 0
        self.closed = False
        self._content = False

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"{self.status_code}")

    def iter_content(self, chunk_size=1):
        for chunk in self.chunks:
            self.read += 1
            yield chunk

    def close(self):
        self.closed = True

    @property
    def content(self):
        return self._content


class TestImageDownloadCap:
    """A source that sent a huge or endless image body was read into memory whole."""

    def test_a_body_under_the_cap_is_returned_whole(self):
        resp = _StreamedResponse([b"ab", b"cd"], content_length="4")
        with patch.object(fetch._session, "get", return_value=resp) as get:
            assert fetch._get("https://images.example/7.jpg", max_bytes=4).content == b"abcd"
        assert get.call_args.kwargs["stream"] is True
        assert resp.closed

    def test_a_declared_length_over_the_cap_is_refused_unread(self):
        resp = _StreamedResponse([b"x" * 10], content_length="11")
        with patch.object(fetch._session, "get", return_value=resp), \
                pytest.raises(fetch.UnusableRecord, match="limit"):
            fetch._get("https://images.example/7.jpg", max_bytes=10)
        assert resp.read == 0
        assert resp.closed

    def test_an_undeclared_body_stops_at_the_cap(self):
        resp = _StreamedResponse([b"x" * 4] * 1000)
        with patch.object(fetch._session, "get", return_value=resp), \
                pytest.raises(fetch.UnusableRecord, match="limit"):
            fetch._get("https://images.example/7.jpg", max_bytes=10)
        assert resp.read == 3
        assert resp.closed

    def test_an_http_error_still_raises_as_a_network_failure(self):
        resp = _StreamedResponse([], status=503)
        with patch.object(fetch._session, "get", return_value=resp), pytest.raises(requests.HTTPError):
            fetch._get("https://images.example/7.jpg", max_bytes=10)
        assert resp.closed

    def test_every_fetcher_caps_its_image_download(self):
        met = TestMalformedRecords._met({"isPublicDomain": True, "title": "River", "primaryImage": "https://images.example/7.jpg"})
        with patch("fetch._get", side_effect=met) as get:
            fetch.fetch_met(quality_gate=False)
        assert get.call_args.kwargs["max_bytes"] == fetch.MAX_IMAGE_BYTES
        aic = TestMalformedRecords._aic(
            {"is_public_domain": True, "id": 3, "title": "River", "image_id": "abc-123"},
        )
        with patch("fetch._get", side_effect=aic) as get:
            fetch.fetch_artic(quality_gate=False)
        assert get.call_args.kwargs["max_bytes"] == fetch.MAX_IMAGE_BYTES
        unsplash = TestUnsplashRecords._unsplash({"description": "Lake"})
        with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
                patch("fetch._get", side_effect=unsplash) as get:
            fetch.fetch_unsplash(quality_gate=False)
        assert get.call_args.kwargs["max_bytes"] == fetch.MAX_IMAGE_BYTES

    def test_an_oversized_image_costs_a_candidate_not_a_network_attempt(self):
        search = _resp({"total": 1, "objectIDs": [7]})
        obj = _resp({"isPublicDomain": True, "title": "River", "primaryImage": "https://images.example/7.jpg"})
        responses = [search, search, obj, fetch.UnusableRecord("over the limit"),
                     search, search, obj, _resp(content=_tiny_jpeg())]
        with patch("fetch._get", side_effect=responses), patch("fetch.time.sleep") as sleep:
            art = fetch.fetch_met(quality_gate=False)
        assert art.title == "River"
        assert sleep.call_count == 0


@pytest.mark.parametrize("raw", [
    "https://images.unsplash.example/photo-1",
    "https://images.unsplash.example/photo-1?ixid=abc&ixlib=rb-4",
])
def test_unsplash_size_is_requested_as_query_parameters(raw):
    """"&w=3840" was appended to the raw URL, so one without a query string
    asked for the path "photo-1&w=3840&q=85" and 404ed."""
    record = {"description": "Lake", "urls": {"raw": raw}, "links": {"html": "https://unsplash.com/photos/p"}}
    with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
            patch("fetch._get", side_effect=[_resp(record), _resp(content=_tiny_jpeg())]) as get:
        fetch.fetch_unsplash(quality_gate=False)
    image_call = get.call_args
    sent = requests.Request("GET", image_call.args[0], params=image_call.kwargs.get("params")).prepare().url
    assert sent is not None
    parts = urlsplit(sent)
    assert parts.path == "/photo-1"
    assert parse_qs(parts.query)["w"] == ["3840"]
    assert parse_qs(parts.query)["q"] == ["85"]


@pytest.mark.parametrize("link,expected", [
    ("https://unsplash.com/@janedoe", "https://unsplash.com/@janedoe"),
    ("javascript:alert(1)", ""),
    ("file:///etc/passwd", ""),
    ("//unsplash.com/@janedoe", ""),
    ("https://", ""),
    ("  https://unsplash.com/@a  ", "https://unsplash.com/@a"),
])
def test_unsplash_photographer_url_is_published_only_as_an_http_link(link, expected):
    record = {"description": "Lake", "urls": {"raw": "https://images.unsplash.example/p?ixid=1"},
              "links": {"html": "https://unsplash.com/photos/p"},
              "user": {"name": "Jane Doe", "links": {"html": link}}}
    with patch.dict("os.environ", {"UNSPLASH_ACCESS_KEY": "k"}), \
            patch("fetch._get", side_effect=[_resp(record), _resp(content=_tiny_jpeg())]):
        art = fetch.fetch_unsplash(quality_gate=False)
    assert art.photographer_url == expected
