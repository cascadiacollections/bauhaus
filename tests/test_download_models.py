"""Tests for models/download_models.py checksum verification.

The weights are cached in CI under a key derived from this script, and
urlretrieve() reports success for a truncated body, so the checksum is the only
thing standing between a corrupt download and every later run replaying it out
of the Actions cache.
"""

import hashlib
import importlib.util
import sys
from email.message import Message
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "models" / "download_models.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("download_models", _SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["download_models"] = module
    spec.loader.exec_module(module)
    return module


dm = _load_module()


# Each downloaded file and the source module that consumes it. The NIMA
# archive is converted before use, so nima.py names the .npz rather than the
# .h5 it was built from.
_CONSUMERS = {
    "vgg_normalised.pth": ("stylize.py", "vgg_normalised.pth"),
    "decoder.pth": ("stylize.py", "decoder.pth"),
    "mobilenet_weights.h5": ("nima.py", dm.NIMA_CONVERTED),
}


class TestPinnedChecksums:
    def test_every_file_has_a_sha256(self):
        assert set(dm._FILES) == set(_CONSUMERS)
        for name, (url, digest) in dm._FILES.items():
            assert url.startswith("https://"), f"{name} is not fetched over TLS"
            assert len(digest) == 64, f"{name} checksum is not a SHA-256 hex digest"
            int(digest, 16)  # raises unless hex

    def test_each_weight_file_is_loaded_by_its_module(self):
        """A weight file renamed in one place and not the other fails silently."""
        src = Path(__file__).resolve().parent.parent / "src"
        for name, (module, symbol) in _CONSUMERS.items():
            source = (src / module).read_text(encoding="utf-8")
            assert symbol in source, f"{name} is downloaded but {module} never loads it"


class TestSha256File:
    def test_matches_hashlib(self, tmp_path):
        target = tmp_path / "blob.bin"
        payload = b"bauhaus" * 5000
        target.write_bytes(payload)
        assert dm.sha256_file(target) == hashlib.sha256(payload).hexdigest()

    def test_reads_files_larger_than_one_chunk(self, tmp_path):
        target = tmp_path / "big.bin"
        payload = b"x" * (dm._CHUNK * 2 + 17)
        target.write_bytes(payload)
        assert dm.sha256_file(target) == hashlib.sha256(payload).hexdigest()


class TestDownloadModels:
    def _pin(self, monkeypatch, payload: bytes, name: str = "decoder.pth"):
        monkeypatch.setattr(
            dm, "_FILES",
            {name: (f"https://example.invalid/{name}", hashlib.sha256(payload).hexdigest())},
        )
        # The real conversion needs the NIMA .h5, which these fixtures do not
        # write; the conversion itself is covered by TestConvertNima.
        monkeypatch.setattr(dm, "convert_nima", lambda weights_dir: None)
        # Retries back off for real seconds; record the waits instead.
        self.sleeps: list[float] = []
        monkeypatch.setattr(dm, "_sleep", self.sleeps.append)

    def test_valid_existing_file_is_not_redownloaded(self, tmp_path, monkeypatch):
        payload = b"good-weights"
        self._pin(monkeypatch, payload)
        (tmp_path / "decoder.pth").write_bytes(payload)

        called = []
        monkeypatch.setattr(dm, "urlretrieve", lambda *a, **k: called.append(a))
        dm.download_models(tmp_path)
        assert called == []

    def test_corrupt_existing_file_is_replaced(self, tmp_path, monkeypatch):
        """The cached-corruption case: a truncated file already on disk."""
        payload = b"good-weights"
        self._pin(monkeypatch, payload)
        dest = tmp_path / "decoder.pth"
        dest.write_bytes(b"truncated")

        def fake_retrieve(url, target):
            Path(target).write_bytes(payload)

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        dm.download_models(tmp_path)
        assert dest.read_bytes() == payload

    def test_download_with_bad_checksum_raises_and_removes_the_file(self, tmp_path, monkeypatch):
        self._pin(monkeypatch, b"expected-content")

        def fake_retrieve(url, target):
            Path(target).write_bytes(b"something-else")

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        with pytest.raises(RuntimeError, match="Checksum mismatch"):
            dm.download_models(tmp_path)
        assert not (tmp_path / "decoder.pth").exists()

    def test_missing_file_is_downloaded(self, tmp_path, monkeypatch):
        payload = b"fresh-weights"
        self._pin(monkeypatch, payload)

        def fake_retrieve(url, target):
            Path(target).write_bytes(payload)

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        dm.download_models(tmp_path)
        assert (tmp_path / "decoder.pth").read_bytes() == payload

    def test_network_failure_cleans_up_the_partial_file(self, tmp_path, monkeypatch):
        self._pin(monkeypatch, b"never-arrives")

        def fake_retrieve(url, target):
            Path(target).write_bytes(b"half-a-fi")
            raise OSError("connection reset")

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        with pytest.raises(RuntimeError, match="Failed to download"):
            dm.download_models(tmp_path)
        assert not (tmp_path / "decoder.pth").exists()

    def test_transient_http_error_is_retried(self, tmp_path, monkeypatch):
        """The 2026-11-08 failure: one 504 from the release CDN."""
        payload = b"fresh-weights"
        self._pin(monkeypatch, payload)
        calls = []

        def fake_retrieve(url, target):
            calls.append(url)
            if len(calls) == 1:
                Path(target).write_bytes(b"partial")
                raise HTTPError(url, 504, "Gateway Time-out", Message(), None)
            Path(target).write_bytes(payload)

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        dm.download_models(tmp_path)
        assert len(calls) == 2
        assert self.sleeps == [dm._RETRY_DELAYS[0]]
        assert (tmp_path / "decoder.pth").read_bytes() == payload

    def test_persistent_network_failure_gives_up_after_every_retry(self, tmp_path, monkeypatch):
        self._pin(monkeypatch, b"never-arrives")
        calls = []

        def fake_retrieve(url, target):
            calls.append(url)
            raise URLError("timed out")

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        with pytest.raises(RuntimeError, match="Failed to download"):
            dm.download_models(tmp_path)
        assert len(calls) == len(dm._RETRY_DELAYS) + 1
        assert self.sleeps == list(dm._RETRY_DELAYS)

    def test_client_error_is_not_retried(self, tmp_path, monkeypatch):
        self._pin(monkeypatch, b"gone")
        calls = []

        def fake_retrieve(url, target):
            calls.append(url)
            raise HTTPError(url, 404, "Not Found", Message(), None)

        monkeypatch.setattr(dm, "urlretrieve", fake_retrieve)
        with pytest.raises(RuntimeError, match="HTTP Error 404"):
            dm.download_models(tmp_path)
        assert len(calls) == 1
        assert self.sleeps == []


class TestConvertNima:
    """The .npz is a build product, so its freshness has to be self-checking."""

    def _archive(self, path: Path, source_sha: str) -> None:
        import numpy as np

        arrays: dict[str, Any] = {dm._SOURCE_SHA_KEY: np.array(source_sha), "dense.bias": np.zeros(10)}
        np.savez(path, **arrays)

    def test_conversion_is_skipped_when_the_archive_is_current(self, tmp_path, monkeypatch):
        source = tmp_path / dm.NIMA_SOURCE
        source.write_bytes(b"keras-weights")
        self._archive(tmp_path / dm.NIMA_CONVERTED, dm.sha256_file(source))

        monkeypatch.setattr(dm, "_keras_to_torch", _unexpected_conversion)
        dm.convert_nima(tmp_path)

    def test_a_changed_source_triggers_reconversion(self, tmp_path, monkeypatch):
        """Re-pinning the upstream weights must not leave stale arrays behind."""
        import numpy as np

        source = tmp_path / dm.NIMA_SOURCE
        source.write_bytes(b"new-keras-weights")
        self._archive(tmp_path / dm.NIMA_CONVERTED, "0" * 64)

        monkeypatch.setattr(dm, "_keras_to_torch", lambda path: {"dense.bias": np.ones(10)})
        dm.convert_nima(tmp_path)

        with np.load(tmp_path / dm.NIMA_CONVERTED) as archive:
            assert archive["dense.bias"].tolist() == [1.0] * 10
            assert str(archive[dm._SOURCE_SHA_KEY]) == dm.sha256_file(source)

    def test_an_unreadable_archive_is_rebuilt(self, tmp_path, monkeypatch):
        import numpy as np

        source = tmp_path / dm.NIMA_SOURCE
        source.write_bytes(b"keras-weights")
        (tmp_path / dm.NIMA_CONVERTED).write_bytes(b"not an npz")

        monkeypatch.setattr(dm, "_keras_to_torch", lambda path: {"dense.bias": np.zeros(10)})
        dm.convert_nima(tmp_path)

        with np.load(tmp_path / dm.NIMA_CONVERTED) as archive:
            assert str(archive[dm._SOURCE_SHA_KEY]) == dm.sha256_file(source)

    @pytest.mark.parametrize("keep", [0, 100, -30])
    def test_a_cut_short_archive_is_rebuilt(self, tmp_path, monkeypatch, keep):
        """A run killed while writing the .npz must not fail every run after it."""
        import numpy as np

        source = tmp_path / dm.NIMA_SOURCE
        source.write_bytes(b"keras-weights")
        dest = tmp_path / dm.NIMA_CONVERTED
        self._archive(dest, dm.sha256_file(source))
        dest.write_bytes(dest.read_bytes()[:keep])

        monkeypatch.setattr(dm, "_keras_to_torch", lambda path: {"dense.bias": np.ones(10)})
        dm.convert_nima(tmp_path)

        with np.load(dest) as archive:
            assert archive["dense.bias"].tolist() == [1.0] * 10
            assert str(archive[dm._SOURCE_SHA_KEY]) == dm.sha256_file(source)


def _unexpected_conversion(path):
    raise AssertionError("conversion ran despite an up-to-date archive")
