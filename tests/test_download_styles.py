"""Tests for styles/download_styles.py: a short download must not pass as a good file.

urlopen() hands back a body cut short by the connection without an error, and
the manifest has no checksum. Without a length check the partial file is kept,
and every later run skips it as already present.
"""

import http.server
import importlib.util
import json
import sys
import threading
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "styles" / "download_styles.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("download_styles", _SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["download_styles"] = module
    spec.loader.exec_module(module)
    return module


ds = _load_module()

DECLARED_BYTES = 1000
SENT_BYTES = 500


class _ShortBody(http.server.BaseHTTPRequestHandler):
    """Declares DECLARED_BYTES, sends SENT_BYTES, then closes the connection."""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(DECLARED_BYTES))
        self.end_headers()
        self.wfile.write(b"x" * SENT_BYTES)
        self.close_connection = True

    def log_message(self, format, *args):
        pass


@pytest.fixture
def short_url():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ShortBody)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/style.jpg"
    finally:
        server.shutdown()
        server.server_close()


def test_short_body_raises(tmp_path, short_url):
    with pytest.raises(OSError, match="truncated"):
        ds._fetch_to(short_url, tmp_path / "style.jpg")


def test_short_body_is_reported_and_not_kept(tmp_path, short_url, monkeypatch):
    manifest = tmp_path / "styles.json"
    manifest.write_text(json.dumps([{"filename": "style.jpg", "download_url": short_url}]))
    monkeypatch.setattr(ds, "MANIFEST", manifest)
    styles_dir = tmp_path / "styles"
    styles_dir.mkdir()

    failed = ds.download_styles(styles_dir)

    assert failed == ["style.jpg"]
    assert not (styles_dir / "style.jpg").exists()
