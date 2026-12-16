"""The published metadata contract, enforced where the JSON is written.

Clients decode metadata.json with typed models: bauhaus-android's
ArtworkMetadata reads every text field as a string, `variants` as objects with
integer sizes and `license_details` as an object of strings. One wrong-typed
field used to fail the whole day in the app (bauhaus-android#206), and a
published day can never be rewritten, so the shape is checked before upload
rather than tolerated by every reader afterwards.
"""

import json
import math
from datetime import date

import pytest
from helpers import FakeGitHub, make_github_client
from hypothesis import given
from hypothesis import strategies as st

import upload as upload_mod
from upload import CLIENT_TEXT_FIELDS, prepare_metadata_for_upload, serialize_metadata, upload

DAY = date(2026, 1, 2)
TAG = "art-2026-01-02"


def strict_loads(data: bytes):
    """json.loads that refuses NaN and Infinity, as JSON.parse and kotlinx do."""

    def reject(constant):
        raise ValueError(f"{constant} is not JSON")

    return json.loads(data, parse_constant=reject)


# --- Values a field could hold by mistake ------------------------------------

json_scalars = st.one_of(
    st.none(),
    st.booleans(),
    st.integers(min_value=-(2**63), max_value=2**63),
    st.floats(allow_nan=True, allow_infinity=True),
    st.text(max_size=20),
)
json_values = st.recursive(
    json_scalars,
    lambda inner: st.one_of(
        st.lists(inner, max_size=3),
        st.dictionaries(st.text(max_size=8), inner, max_size=3),
    ),
    max_leaves=8,
)
variant_entries = st.one_of(
    json_values,
    st.fixed_dictionaries(
        {},
        optional={
            "type": json_values,
            "format": json_values,
            "width": json_values,
            "height": json_values,
            "url": json_values,
            "size_bytes": json_values,
        },
    ),
)
metadata_dicts = st.fixed_dictionaries(
    {},
    optional={
        **dict.fromkeys(CLIENT_TEXT_FIELDS, json_values),
        "variants": st.one_of(json_values, st.lists(variant_entries, max_size=4)),
        "license_details": st.one_of(
            json_values,
            st.dictionaries(st.sampled_from(["type", "url", "source", "source_url"]), json_values),
        ),
        "aesthetic": json_values,
        "alpha": st.floats(allow_nan=True, allow_infinity=True),
    },
)


def _assert_contract(doc: dict) -> None:
    for field in CLIENT_TEXT_FIELDS:
        if field in doc:
            assert isinstance(doc[field], str), (field, doc[field])
    if "variants" in doc:
        assert isinstance(doc["variants"], list)
        for entry in doc["variants"]:
            assert isinstance(entry, dict), entry
            for key in ("type", "format", "url"):
                if key in entry:
                    assert isinstance(entry[key], str), (key, entry)
            for key in ("width", "height"):
                if key in entry:
                    assert type(entry[key]) is int and 0 <= entry[key] <= 2**31 - 1, (key, entry)
            if "size_bytes" in entry:
                assert type(entry["size_bytes"]) is int and 0 <= entry["size_bytes"] <= 2**63 - 1
    if "license_details" in doc:
        details = doc["license_details"]
        assert isinstance(details, dict)
        assert all(isinstance(v, str) for v in details.values()), details


@given(metadata_dicts)
def test_published_metadata_is_strict_json_in_the_client_shape(metadata):
    doc = strict_loads(serialize_metadata(prepare_metadata_for_upload(metadata, today=DAY)))
    _assert_contract(doc)
    assert doc["published_date"] == DAY.isoformat()


def test_a_well_formed_document_is_unchanged():
    metadata = {
        "title": "Harbor at Dusk",
        "artist": "A. Painter",
        "date": "ca. 1889",
        "source": "met",
        "license": "CC0-1.0",
        "variants": [{"type": "stylized", "format": "image/jpeg", "width": 2048, "height": 1365,
                      "url": "/api/2026-01-02", "size_bytes": 812345}],
        "license_details": {"type": "CC0-1.0", "url": "https://creativecommons.org/publicdomain/zero/1.0/"},
        "aesthetic": {"score": 6.1, "method": "heuristic-v1"},
        "exif": {"Make": "Canon"},
        "alpha": 0.8,
    }
    prepared = prepare_metadata_for_upload(metadata, today=DAY)
    assert {k: prepared[k] for k in metadata} == metadata


def test_numbers_stay_text_and_other_types_become_empty():
    prepared = prepare_metadata_for_upload(
        {"date": 1889, "title": None, "artist": ["x"], "style_artist": True, "source_url": 2.5},
        today=DAY,
    )
    assert prepared["date"] == "1889"
    assert prepared["title"] == ""
    assert prepared["artist"] == ""
    assert prepared["style_artist"] == ""
    assert prepared["source_url"] == "2.5"


def test_variant_sizes_are_integers_or_left_out():
    prepared = prepare_metadata_for_upload(
        {"variants": [
            {"type": "stylized", "width": 3736.0, "height": "2490", "size_bytes": -1},
            None,
            "original",
            {"type": "original", "width": True, "height": math.nan, "size_bytes": 10},
        ]},
        today=DAY,
    )
    assert prepared["variants"] == [
        {"type": "stylized", "width": 3736},
        {"type": "original", "size_bytes": 10},
    ]


def test_non_finite_numbers_are_published_as_null():
    # json.dumps writes NaN and Infinity bare, which is not JSON: JSON.parse in
    # the Worker's feed and kotlinx in the app both reject the whole document.
    prepared = prepare_metadata_for_upload(
        {"aesthetic": {"score": math.nan, "nima_mean": math.inf}, "alpha": -math.inf}, today=DAY,
    )
    doc = strict_loads(serialize_metadata(prepared))
    assert doc["aesthetic"] == {"score": None, "nima_mean": None}
    assert doc["alpha"] is None


# --- dates.json carried forward from the previous day ------------------------


def _upload_after(previous_dates_json: bytes) -> list[str]:
    fake = FakeGitHub()
    previous = fake.add_release("art-2026-01-01")
    fake.add_asset(previous, "dates.json", previous_dates_json)
    client = make_github_client(fake)
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(upload_mod, "_get_client", lambda repo=None: client)
        mp.setattr(upload_mod, "_sleep", lambda _s: None)
        upload(original_bytes=b"o", stylized_bytes=b"s", metadata={"title": "T"}, today=DAY)
    return json.loads(fake.files(TAG)["dates.json"])["dates"]


@pytest.mark.parametrize(
    "body",
    [
        b"not json",
        b"[]",
        b"null",
        b'{"dates": null}',
        b'{"dates": "2025-12-30"}',
        b'{"dates": [null, 5, ["2025-12-29"], "2025-12-30"]}',
        b'{"dates": ["2025-12-30", "2025-13-45", "garbage", "2025-12-30T00:00:00Z", "2099-01-01"]}',
    ],
)
def test_a_malformed_previous_dates_json_does_not_stop_the_publish(body):
    # Releases are immutable, so a bad snapshot would otherwise fail every
    # later day's publish, or be copied into every later snapshot for good.
    dates = _upload_after(body)
    assert dates[0] == DAY.isoformat()
    assert "2026-01-01" in dates
    assert all(isinstance(d, str) and date.fromisoformat(d) <= DAY for d in dates)
    assert set(dates) <= {"2026-01-02", "2026-01-01", "2025-12-30"}


@given(st.lists(json_values, max_size=6))
def test_carried_dates_are_always_real_days_up_to_today(entries):
    dates = _upload_after(json.dumps({"dates": entries}).encode())
    assert dates == sorted(set(dates), reverse=True)
    for d in dates:
        assert date.fromisoformat(d).isoformat() == d and d <= DAY.isoformat()
