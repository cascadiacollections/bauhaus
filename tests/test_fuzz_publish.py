"""Property tests for the publishing side: metadata bytes, signing, and the release protocol.

A published day is immutable, so the properties here are about what can never
be allowed to become visible: a release that is missing a file, metadata that
is not JSON, a signature over bytes other than the ones uploaded. The upload
protocol is run against the in-memory GitHub from helpers.py with requests
failing at arbitrary points — refused, dropped, or carried out and then lost
on the way back — and with another generator publishing the same date midway.
"""

import hashlib
import json
import math
import subprocess
import sys
import tempfile
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.parse import urlsplit

import pytest
import requests
from fuzzing import awkward_text, budget, mostly
from helpers import UPLOADS, FakeGitHub, FakeResponse, make_github_client
from hypothesis import example, given
from hypothesis import strategies as st

import benchmark_gate
import upload as upload_mod
from sign_metadata import sign_metadata
from upload import (
    IMMUTABLE_CACHE,
    AlreadyPublishedError,
    GitHubAPIError,
    prepare_metadata_for_upload,
    serialize_metadata,
    upload,
)

TODAY = date(2026, 6, 9)
TAG = "art-2026-06-09"

# JSON as the pipeline can produce it: any text, but only finite numbers.
_finite_json = st.recursive(
    st.one_of(
        st.none(),
        st.booleans(),
        st.integers(min_value=-(2**63), max_value=2**64),
        st.floats(allow_nan=False, allow_infinity=False),
        awkward_text,
    ),
    lambda children: st.lists(children, max_size=4) | st.dictionaries(awkward_text, children, max_size=4),
    max_leaves=10,
)
metadata_dicts = st.dictionaries(
    st.sampled_from(["title", "artist", "date", "generated_at", "published_date", "source", "exif"])
    | awkward_text,
    _finite_json,
    max_size=8,
)


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    monkeypatch.setattr(upload_mod, "_sleep", lambda _s: None)


# --- Metadata bytes ---------------------------------------------------------------


def _reject_constant(token: str):
    raise AssertionError(f"{token} is not JSON")


@given(metadata=metadata_dicts, days=st.integers(min_value=-400, max_value=400))
def test_prepared_metadata_is_canonical_strict_json(metadata, days):
    today = TODAY + timedelta(days=days)
    before = json.dumps(metadata, sort_keys=True)
    prepared = prepare_metadata_for_upload(
        metadata, today=today, generated_at=datetime(2026, 6, 9, 4, tzinfo=UTC)
    )

    assert json.dumps(metadata, sort_keys=True) == before, "the caller's dict was modified"
    assert prepared["published_date"] == today.isoformat()
    # Text fields come out as text: kept when they were strings, a number
    # spelled out, anything else empty (test_publish_contract.py).
    assert prepared["date"] == upload_mod._client_text(metadata.get("date", today.isoformat()))
    assert prepared["generated_at"] == upload_mod._client_text(
        metadata.get("generated_at", "2026-06-09T04:00:00+00:00")
    )
    # Signing and upload each prepare; the second pass must change nothing.
    assert prepare_metadata_for_upload(prepared, today=today) == prepared

    data = serialize_metadata(prepared)
    data.decode("ascii")
    assert json.loads(data, parse_constant=_reject_constant) == prepared
    assert serialize_metadata(dict(reversed(prepared.items()))) == data
    assert isinstance(upload_mod._release_body(prepared), str)


@given(
    metadata=metadata_dicts,
    key_id=st.none() | st.sampled_from(["ABCD1234", "me@example.org"]),
    passphrase=st.none() | st.text(st.characters(exclude_categories=("Cs",)), max_size=12),
    outcome=st.sampled_from(["signed", "signed", "exit 2", "no gpg", "timeout", "os error"]),
)
def test_signature_covers_exactly_the_uploaded_bytes_and_failure_is_never_fatal(
    metadata,
    key_id,
    passphrase,
    outcome,
):
    metadata_json = serialize_metadata(prepare_metadata_for_upload(metadata, today=TODAY))
    seen: dict = {}

    def gpg(cmd, **kwargs):
        seen["cmd"], seen["input"] = cmd, kwargs.get("input")
        seen["signed"] = Path(cmd[-1]).read_bytes()
        if outcome == "no gpg":
            raise FileNotFoundError("gpg")
        if outcome == "timeout":
            raise subprocess.TimeoutExpired(cmd, 30)
        if outcome == "os error":
            raise PermissionError("gpg")
        Path(cmd[cmd.index("--output") + 1]).write_bytes(b"SIG:" + hashlib.sha256(seen["signed"]).digest())
        return MagicMock(returncode=0 if outcome == "signed" else 2, stderr=b"\xff no secret key")

    with patch("sign_metadata.subprocess.run", side_effect=gpg):
        # What main() does: sign the decoded upload bytes.
        signature = sign_metadata(metadata_json.decode("utf-8"), key_id=key_id, passphrase=passphrase)
        # A dict is signed in its canonical form, whatever order it arrives in.
        shuffled = dict(reversed(json.loads(metadata_json).items()))
        from_dict = sign_metadata(shuffled, key_id=key_id, passphrase=passphrase)

    assert seen["signed"] == metadata_json
    if outcome == "signed":
        assert signature == from_dict == b"SIG:" + hashlib.sha256(metadata_json).digest()
    else:
        assert signature is None and from_dict is None
    # The passphrase travels on stdin only: argv is fixed words, the key and two paths.
    fixed = {
        "gpg",
        "--batch",
        "--yes",
        "--output",
        "--detach-sign",
        "--passphrase-fd",
        "0",
        "--pinentry-mode",
        "loopback",
        "--local-user",
        key_id,
    }
    assert [word for word in seen["cmd"] if word not in fixed] == [seen["cmd"][4], seen["cmd"][-1]]
    if passphrase:
        assert seen["input"] == passphrase.encode() + b"\n"
    else:
        assert seen["input"] is None


# --- Retry policy -------------------------------------------------------------------


@given(
    retry_after=st.none()
    | awkward_text
    | st.sampled_from(
        [
            "0",
            "5",
            " 7 ",
            "1e3",
            "nan",
            "inf",
            "-inf",
            "-1",
            "1e400",
            "0x10",
            "１２",
            "Wed, 21 Oct 2026 07:28:00 GMT",
        ]
    )
    | st.floats().map(str),
    status=st.sampled_from([403, 429, 500, 503]),
    attempt=st.integers(min_value=0, max_value=upload_mod._MAX_ATTEMPTS),
)
def test_backoff_is_always_a_delay_sleep_accepts(retry_after, status, attempt):
    headers = {} if retry_after is None else {"Retry-After": retry_after}
    for response in (FakeResponse(status, headers=headers), None):
        delay = upload_mod._backoff(response, attempt)  # ty: ignore[invalid-argument-type]
        assert math.isfinite(delay) and 0 <= delay <= upload_mod._MAX_BACKOFF


# --- The release protocol under failure -----------------------------------------------

_REFUSALS = [500, 502, 503, 429, 403, 400]
_fault = st.one_of(
    st.tuples(st.just("refuse"), st.sampled_from(_REFUSALS)),
    st.tuples(st.just("drop"), st.sampled_from(["connection", "timeout"])),
    st.tuples(st.just("lose"), st.sampled_from([502, 504, 403, 422, "connection", "timeout"])),
    st.tuples(st.just("stall"), st.sampled_from([502, "connection"])),
    st.just(("rival", None)),
)
# Where a fault strikes: the n-th request of one kind, so that the rare
# requests (the publish, a draft's deletion) are disturbed as often as uploads.
_REQUESTS = [
    ("GET", "releases"),
    ("GET", "repo"),
    ("GET", "release_by_tag"),
    ("GET", "list_assets"),
    ("GET", "asset"),
    ("POST", "releases"),
    ("POST", "upload"),
    ("PATCH", "release"),
    ("DELETE", "release"),
    ("DELETE", "asset"),
]
fault_scripts = st.dictionaries(
    st.tuples(
        st.sampled_from(_REQUESTS),
        st.integers(min_value=0, max_value=3) | st.integers(min_value=0, max_value=12),
    ),
    _fault,
    max_size=5,
)

_ERRORS = {"connection": requests.ConnectionError, "timeout": requests.Timeout}


class FlakyGitHub(FakeGitHub):
    """FakeGitHub with faults scripted for the n-th request of a kind.

    refuse: answer with an error status, having done nothing.
    drop:   fail in transit, having done nothing.
    lose:   carry the request out, then lose the answer on the way back.
    stall:  the same, but an upload dies midway and leaves an empty asset behind.
    rival:  another generator publishes today's release just before the request.
    """

    def __init__(self, script: dict):
        super().__init__()
        self.script = dict(script)
        self.seen: dict[tuple[str, str], int] = {}
        self.foreign: dict[int, dict[str, bytes]] = {}

    def publish_foreign(self, tag: str, files: dict[str, bytes], draft: bool = False) -> dict:
        release = self.add_release(tag, draft=draft)
        for name, data in files.items():
            self.add_asset(release, name, data)
        if not draft:
            self.foreign[release["id"]] = dict(files)
        return release

    def request(self, method, url, params=None, json=None, data=None, headers=None, timeout=None):
        parts = urlsplit(url)
        kind = (method, self._kind(method, f"{parts.scheme}://{parts.netloc}", parts.path))
        nth = self.seen.get(kind, 0)
        self.seen[kind] = nth + 1
        kwargs = {"params": params, "json": json, "data": data, "headers": headers, "timeout": timeout}
        fault = self.script.get((kind, nth))
        if fault is None:
            return super().request(method, url, **kwargs)
        action, detail = fault
        if action == "rival":
            if self.release_by_tag(TAG) is None:
                self.publish_foreign(TAG, {"objects.json": b"{}", "dates.json": b'{"dates": ["2026-06-09"]}'})
            return super().request(method, url, **kwargs)
        if action == "stall" and url.startswith(UPLOADS):
            kwargs["data"] = b""
        if action in ("lose", "stall"):
            super().request(method, url, **kwargs)
        if detail in _ERRORS:
            raise _ERRORS[detail]("injected")
        return FakeResponse(detail, b'{"message": "injected"}')


_blob = st.binary(min_size=1, max_size=24)
_day_pool = ["2026-06-08", "2026-06-07", "2026-06-01", "2026-05-31", "2025-12-31", "2026-06-10", "2026-07-01"]


@st.composite
def repositories(draw: st.DrawFn) -> tuple[FlakyGitHub, set[str]]:
    """A repository with history, plus the dates today's dates.json must list."""
    fake = FlakyGitHub(draw(fault_scripts))
    expected_dates = {TODAY.isoformat()}
    newest_earlier: tuple[str, list[str] | None] | None = None
    for day in draw(st.lists(st.sampled_from(_day_pool), unique=True, max_size=5)):
        listed = draw(st.none() | st.lists(st.sampled_from(_day_pool[:5]), max_size=4))
        draft = draw(mostly(st.just(False), st.just(True)))
        files = {} if listed is None else {"dates.json": json.dumps({"dates": listed}).encode()}
        fake.publish_foreign(f"art-{day}", files, draft=draft)
        if not draft and day < TODAY.isoformat():
            expected_dates.add(day)
            if newest_earlier is None or day > newest_earlier[0]:
                newest_earlier = (day, listed)
    if newest_earlier is not None:
        expected_dates.update(newest_earlier[1] or [])
    if draw(st.booleans()):
        fake.publish_foreign("v1.0", {"notes.txt": b"unrelated"})
    for _ in range(draw(st.integers(min_value=0, max_value=2))):
        # What a crashed run leaves behind: a draft for today, perhaps half filled.
        fake.publish_foreign(
            TAG, draw(st.dictionaries(st.sampled_from(["original.jpg", "objects.json"]), _blob)), draft=True
        )
    if draw(mostly(st.just(False), st.just(True), odds=9)):
        fake.publish_foreign(TAG, {"objects.json": b"{}"})
    return fake, expected_dates


@given(
    repository=repositories(),
    original=_blob,
    stylized=_blob,
    metadata=metadata_dicts,
    manifest=st.none() | st.fixed_dictionaries({"date": st.just("2026-06-09"), "variants": st.just([])}),
    variants=st.none()
    | st.dictionaries(st.sampled_from(["avif", "webp", "progressive.jpg", "stripped.jpg"]), _blob),
    stripped=st.none() | _blob,
    signature=st.none() | _blob,
    overwrite=st.booleans(),
)
def test_a_published_day_is_always_complete_whatever_fails(
    repository,
    original,
    stylized,
    metadata,
    manifest,
    variants,
    stripped,
    signature,
    overwrite,
):
    fake, expected_dates = repository
    published_before = fake.release_by_tag(TAG) is not None
    client = make_github_client(fake)

    keys = failure = None
    with patch("upload._get_client", side_effect=lambda repo=None: client), patch("upload.datetime") as clock:
        clock.now.return_value = datetime(2026, 6, 9, 4, 0, 1, tzinfo=UTC)
        try:
            keys = upload(
                original,
                stylized,
                metadata,
                manifest=manifest,
                today=TODAY,
                variants=variants,
                stripped_bytes=stripped,
                metadata_sig=signature,
                overwrite=overwrite,
            )
        except (AlreadyPublishedError, GitHubAPIError, requests.ConnectionError, requests.Timeout) as exc:
            failure = exc

    # Nothing that was ever visible has been deleted or altered. Deleting a
    # published release would also burn its tag for good.
    assert fake.burned == set()
    for release_id, files in fake.foreign.items():
        release = fake.releases.get(release_id)
        assert release is not None and release["draft"] is False
        assert {a["name"]: a["_data"] for a in fake.assets.values() if a["_release"] == release_id} == files

    visible = [r for r in fake.releases.values() if r["tag_name"] == TAG and not r["draft"]]
    assert len(visible) <= 1
    ours = [r for r in visible if r["id"] not in fake.foreign]

    if published_before:
        assert isinstance(failure, AlreadyPublishedError | GitHubAPIError | requests.RequestException)
        assert not ours
    if isinstance(failure, AlreadyPublishedError):
        assert visible and not ours, "reported as already published, but nobody else published it"
    if keys is not None:
        assert ours, "upload() returned without a published release"
    if not ours:
        return

    # Our release is visible, so every file a client can be pointed at is there.
    files = fake.files(TAG)
    prepared = prepare_metadata_for_upload(
        metadata, today=TODAY, generated_at=datetime(2026, 6, 9, 4, 0, 1, tzinfo=UTC)
    )
    expected = {
        "original.jpg": original,
        "stylized.jpg": stylized,
        "metadata.json": serialize_metadata(prepared),
    }
    for suffix, data in (variants or {}).items():
        if not (suffix == "stripped.jpg" and stripped is not None):
            expected[f"stylized.{suffix}"] = data
    if stripped is not None:
        expected["stylized.stripped.jpg"] = stripped
    if signature is not None:
        expected["metadata.json.sig"] = signature
    if manifest is not None:
        expected["manifest.json"] = json.dumps(manifest, indent=2).encode()

    assert {
        name: data for name, data in files.items() if name not in ("objects.json", "dates.json")
    } == expected
    assert json.loads(files["dates.json"]) == {"dates": sorted(expected_dates, reverse=True)}

    objects = json.loads(files["objects.json"])
    assert sorted(entry["asset"] for entry in objects.values()) == sorted(expected)
    for key, entry in objects.items():
        data = expected[entry["asset"]]
        assert key.split("/")[1:] == ["2026", "06", f"09.{entry['asset'].split('.', 1)[1]}"]
        assert (entry["etag"], entry["size"]) == (hashlib.sha256(data).hexdigest(), len(data))
        assert entry["cacheControl"] == IMMUTABLE_CACHE
        assert entry["contentType"] == fake.content_types(TAG)[entry["asset"]]
    if keys is not None:
        assert set(keys.values()) == set(objects) | {"dates.json"}


# --- The benchmark gate --------------------------------------------------------------

_seconds = st.floats(min_value=0, max_value=1e6, allow_nan=False) | st.integers(min_value=0, max_value=10**6)


@budget(0.3)
@given(
    total=_seconds,
    style_transfer=_seconds,
    max_total=_seconds,
    max_style_transfer=_seconds,
    extra=st.dictionaries(st.sampled_from(["device", "date", "fetch_artwork"]), awkward_text | _seconds),
)
@example(total=0.5, style_transfer=0.8, max_total=1.0, max_style_transfer=1.0, extra={})
def test_benchmark_gate_rejects_impossible_timings_or_exceeded_thresholds(
    total,
    style_transfer,
    max_total,
    max_style_transfer,
    extra,
):
    payload = {**extra, "total_sec": total, "timings_sec": {**extra, "style_transfer": style_transfer}}
    with tempfile.TemporaryDirectory() as tmp:
        metrics = Path(tmp) / "metrics.json"
        metrics.write_text(json.dumps(payload), encoding="utf-8")
        argv = [
            "benchmark_gate.py",
            "--metrics",
            str(metrics),
            "--max-total",
            repr(float(max_total)),
            "--max-style-transfer",
            repr(float(max_style_transfer)),
        ]
        with patch.object(sys, "argv", argv), patch("builtins.print"):
            exit_code = benchmark_gate.main()
    assert exit_code == int(
        style_transfer > total or total > max_total or style_transfer > max_style_transfer
    )
