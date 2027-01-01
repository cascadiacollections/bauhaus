"""Tests for main.py — styles manifest, style rotation, CLI args, and metadata helpers."""

import os
from io import BytesIO
from unittest.mock import patch

import pytest
from PIL import Image
from PIL.ExifTags import IFD

from main import (
    build_license_details,
    build_manifest,
    build_parser,
    build_variants,
    embed_exif,
    extract_exif,
    generate_variants,
    load_styles_manifest,
    resolve_runtime_profile,
    strip_exif,
)


def _jpeg_bytes(width: int, height: int) -> bytes:
    """Create minimal JPEG bytes of the given dimensions."""
    img = Image.new("RGB", (width, height), color=(128, 64, 32))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=50)
    return buf.getvalue()


class TestLoadStylesManifest:
    def test_loads_real_manifest(self):
        styles = load_styles_manifest()
        assert isinstance(styles, list)
        assert len(styles) > 0

    def test_each_style_has_required_keys(self):
        styles = load_styles_manifest()
        for style in styles:
            assert "filename" in style
            assert "title" in style
            assert "artist" in style

    def test_returns_empty_if_missing(self, tmp_path):
        with patch("main.STYLES_DIR", tmp_path):
            styles = load_styles_manifest()
            assert styles == []


class TestStyleRotation:
    def test_day_of_year_mod_wraps(self):
        styles = load_styles_manifest()
        n = len(styles)
        # Day-of-year mod should produce valid indices for any day
        for day in [1, n, n + 1, 365]:
            idx = day % n
            assert 0 <= idx < n


class TestVariantsCLIArg:
    @pytest.mark.parametrize("value", ["false", "0", "NO", " off ", ""])
    def test_accepts_false_value(self, value):
        assert build_parser().parse_args([f"--variants={value}"]).variants is False

    @pytest.mark.parametrize("value", ["true", "1", "YES", " on "])
    def test_accepts_true_value(self, value):
        assert build_parser().parse_args([f"--variants={value}"]).variants is True

    def test_accepts_bare_flag(self):
        assert build_parser().parse_args(["--variants"]).variants is True

    def test_accepts_no_variants_flag(self):
        assert build_parser().parse_args(["--no-variants"]).variants is False

    @pytest.mark.parametrize("value", ["flase", "2"])
    def test_rejects_invalid_value(self, value, capsys):
        with pytest.raises(SystemExit) as exc:
            build_parser().parse_args([f"--variants={value}"])
        assert exc.value.code == 2
        assert "argument --variants:" in capsys.readouterr().err


class TestAlphaCLIArgs:
    @pytest.mark.parametrize("flag", ["--alpha", "--fg-alpha", "--bg-alpha"])
    @pytest.mark.parametrize("value", ["nan", "inf", "-inf", "-0.01", "1.01"])
    def test_rejects_nonfinite_and_out_of_range_values(self, flag, value, capsys):
        with pytest.raises(SystemExit) as exc:
            build_parser().parse_args([f"{flag}={value}"])
        assert exc.value.code == 2
        assert f"argument {flag}:" in capsys.readouterr().err

    @pytest.mark.parametrize("value", ["0", "0.25", "1"])
    def test_accepts_in_range_values(self, value):
        args = build_parser().parse_args([
            f"--alpha={value}", f"--fg-alpha={value}", f"--bg-alpha={value}",
        ])
        assert args.alpha == args.fg_alpha == args.bg_alpha == float(value)


class TestMaxSizeCLIArg:
    """Tests for --max-size CLI flag and MAX_SIZE env var.

    These build the parser under test via build_parser(). They previously
    constructed a throwaway ArgumentParser with the default duplicated inline,
    so they asserted 1920 while the real default was 1280 and would have passed
    with --max-size deleted from the CLI entirely.
    """

    def test_default_max_size(self):
        """Default --max-size should be 1280 when no env var is set."""
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MAX_SIZE", None)
            args = build_parser().parse_args([])
            assert args.max_size == 1280

    def test_cli_flag_overrides_default(self):
        """--max-size flag should override the default."""
        args = build_parser().parse_args(["--max-size", "1536"])
        assert args.max_size == 1536

    def test_env_var_sets_default(self):
        """MAX_SIZE env var should set the default when no flag is passed."""
        with patch.dict(os.environ, {"MAX_SIZE": "1920"}):
            args = build_parser().parse_args([])
            assert args.max_size == 1920

    @pytest.mark.parametrize("value", ["", "  "])
    def test_blank_env_var_uses_default(self, value, monkeypatch):
        monkeypatch.setenv("MAX_SIZE", value)
        assert build_parser().parse_args([]).max_size == 1280

    def test_cli_flag_overrides_env_var(self):
        """--max-size flag should override MAX_SIZE env var."""
        with patch.dict(os.environ, {"MAX_SIZE": "1920"}):
            args = build_parser().parse_args(["--max-size", "768"])
            assert args.max_size == 768

    @pytest.mark.parametrize("value", ["0", "-1", "not-a-size"])
    def test_rejects_invalid_cli_value(self, value, capsys):
        with pytest.raises(SystemExit) as exc:
            build_parser().parse_args(["--max-size", value])
        assert exc.value.code == 2
        assert "argument --max-size:" in capsys.readouterr().err

    @pytest.mark.parametrize("value", ["0", "-1", "not-a-size"])
    def test_rejects_invalid_env_default(self, value, monkeypatch, capsys):
        monkeypatch.setenv("MAX_SIZE", value)
        with pytest.raises(SystemExit) as exc:
            build_parser().parse_args([])
        assert exc.value.code == 2
        assert "argument --max-size:" in capsys.readouterr().err

    def test_cli_flag_overrides_invalid_env_default(self, monkeypatch):
        monkeypatch.setenv("MAX_SIZE", "not-a-size")
        args = build_parser().parse_args(["--max-size", "768"])
        assert args.max_size == 768


class TestEnvironmentDefaults:
    """MEMORY_PROFILE and GENERATE_VARIANTS, which set the defaults of flags."""

    @pytest.fixture(autouse=True)
    def _clean_env(self, monkeypatch):
        monkeypatch.delenv("MEMORY_PROFILE", raising=False)
        monkeypatch.delenv("GENERATE_VARIANTS", raising=False)

    @pytest.mark.parametrize("name, flag", [
        ("MEMORY_PROFILE", "--memory-profile"),
        ("GENERATE_VARIANTS", "--variants"),
    ])
    def test_rejects_invalid_value(self, name, flag, monkeypatch, capsys):
        monkeypatch.setenv(name, "low-memroy")
        with pytest.raises(SystemExit) as exc:
            build_parser().parse_args([])
        assert exc.value.code == 2
        assert f"argument {flag}:" in capsys.readouterr().err

    def test_flags_override_invalid_values(self, monkeypatch):
        monkeypatch.setenv("MEMORY_PROFILE", "bad")
        monkeypatch.setenv("GENERATE_VARIANTS", "bad")
        args = build_parser().parse_args(["--memory-profile", "low-memory", "--no-variants"])
        assert args.memory_profile == "low-memory"
        assert args.variants is False

    @pytest.mark.parametrize("value", ["", "  "])
    def test_blank_means_unset(self, value, monkeypatch):
        monkeypatch.setenv("MEMORY_PROFILE", value)
        monkeypatch.setenv("GENERATE_VARIANTS", value)
        args = build_parser().parse_args([])
        assert args.memory_profile == "balanced"
        assert args.variants is True

    @pytest.mark.parametrize("value, expected", [
        ("0", False), ("no", False), ("FALSE", False), ("1", True), ("true", True),
    ])
    def test_generate_variants_boolean_spellings(self, value, expected, monkeypatch):
        monkeypatch.setenv("GENERATE_VARIANTS", value)
        assert build_parser().parse_args([]).variants is expected

    @pytest.mark.parametrize(("configured", "expected"), [
        (None, True), ("true", True), ("false", False),
    ])
    def test_balanced_override_respects_variant_defaults(self, monkeypatch, configured, expected):
        monkeypatch.setenv("MEMORY_PROFILE", "low-memory")
        if configured is not None:
            monkeypatch.setenv("GENERATE_VARIANTS", configured)
        args = build_parser().parse_args(["--memory-profile", "balanced"])
        _, variants = resolve_runtime_profile(args.max_size, args.memory_profile, args.variants)
        assert variants is expected

    def test_low_memory_turns_variants_off(self, monkeypatch):
        monkeypatch.setenv("MEMORY_PROFILE", "low-memory")
        monkeypatch.setenv("GENERATE_VARIANTS", "true")
        args = build_parser().parse_args([])
        assert args.memory_profile == "low-memory"
        _, variants = resolve_runtime_profile(args.max_size, args.memory_profile, args.variants)
        assert variants is False


# --- Variant generation ---


class TestResolveRuntimeProfile:
    def test_balanced_profile_keeps_settings(self):
        max_size, variants = resolve_runtime_profile(1536, "balanced", True)
        assert max_size == 1536
        assert variants is True

    def test_low_memory_profile_caps_resolution_and_disables_variants(self):
        max_size, variants = resolve_runtime_profile(2048, "low-memory", True)
        assert max_size == 1024
        assert variants is False


class TestGenerateVariants:
    def _img(self, w: int = 100, h: int = 80) -> Image.Image:
        return Image.new("RGB", (w, h), "red")

    def test_produces_webp(self):
        variants = generate_variants(self._img())
        assert "webp" in variants
        assert len(variants["webp"]) > 0

    def test_produces_progressive_jpeg(self):
        variants = generate_variants(self._img())
        assert "progressive.jpg" in variants
        assert len(variants["progressive.jpg"]) > 0

    def test_produces_stripped_jpeg(self):
        variants = generate_variants(self._img())
        assert "stripped.jpg" in variants
        assert len(variants["stripped.jpg"]) > 0

    def test_avif_skipped_gracefully_or_present(self):
        """AVIF is optional — codec may or may not be available."""
        variants = generate_variants(self._img())
        assert isinstance(variants, dict)
        # At minimum we always get webp, progressive, stripped
        assert len(variants) >= 3

    def test_with_exif_bytes(self):
        img = self._img()
        exif = img.getexif()
        exif[0x010E] = "Test Description"
        exif_bytes = exif.tobytes()
        variants = generate_variants(img, exif_bytes=exif_bytes)
        assert "webp" in variants
        assert "progressive.jpg" in variants

    def test_stripped_has_no_exif(self):
        img = self._img()
        exif = img.getexif()
        exif[0x010E] = "Should Not Appear"
        exif_bytes = exif.tobytes()
        variants = generate_variants(img, exif_bytes=exif_bytes)
        stripped = Image.open(BytesIO(variants["stripped.jpg"]))
        stripped_exif = stripped.getexif()
        assert 0x010E not in stripped_exif


# --- Manifest building ---


class TestBuildManifest:
    def _metadata(self) -> dict:
        return {
            "license": "CC0-1.0",
            "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "source": "met",
            "source_url": "https://www.metmuseum.org/art/collection/search/1",
        }

    def _jpeg_bytes(self, w: int = 200, h: int = 100) -> bytes:
        buf = BytesIO()
        Image.new("RGB", (w, h), "red").save(buf, format="JPEG")
        return buf.getvalue()

    def test_manifest_structure(self):
        stylized_bytes = self._jpeg_bytes(200, 100)
        variants = {"webp": b"w" * 50, "progressive.jpg": b"p" * 60}
        manifest = build_manifest(
            self._metadata(), 200, 100, len(stylized_bytes), variants, "2025-07-14",
        )
        assert manifest["date"] == "2025-07-14"
        assert manifest["aspect_ratio"] == "2:1"
        assert manifest["license"]["type"] == "CC0-1.0"
        assert manifest["source"] == "met"

    def test_includes_jpeg_variant(self):
        stylized_bytes = self._jpeg_bytes(100, 100)
        manifest = build_manifest(
            self._metadata(), 100, 100, len(stylized_bytes), {}, "2025-07-14",
        )
        formats = [v["format"] for v in manifest["variants"]]
        assert "jpeg" in formats

    def test_includes_all_variant_formats(self):
        stylized_bytes = self._jpeg_bytes()
        variants = {
            "avif": b"a" * 40,
            "webp": b"w" * 50,
            "progressive.jpg": b"p" * 60,
            "stripped.jpg": b"s" * 55,
        }
        manifest = build_manifest(
            self._metadata(), 200, 100, len(stylized_bytes), variants, "2025-07-14",
        )
        formats = {v["format"] for v in manifest["variants"]}
        assert formats == {"jpeg", "avif", "webp", "progressive-jpeg", "stripped-jpeg"}

    def test_variant_urls(self):
        stylized_bytes = self._jpeg_bytes()
        variants = {"webp": b"w" * 50}
        manifest = build_manifest(
            self._metadata(), 200, 100, len(stylized_bytes), variants, "2025-07-14",
        )
        urls = {v["format"]: v["url"] for v in manifest["variants"]}
        # Each URL must request its declared format, even if Accept prefers WebP.
        assert urls["jpeg"] == "/api/2025-07-14?format=jpeg"
        assert urls["webp"] == "/api/2025-07-14?format=webp"

    def test_size_bytes(self):
        stylized_bytes = self._jpeg_bytes()
        variants = {"webp": b"w" * 50}
        manifest = build_manifest(
            self._metadata(), 200, 100, len(stylized_bytes), variants, "2025-07-14",
        )
        jpeg_entry = next(v for v in manifest["variants"] if v["format"] == "jpeg")
        assert jpeg_entry["size_bytes"] == len(stylized_bytes)
        webp_entry = next(v for v in manifest["variants"] if v["format"] == "webp")
        assert webp_entry["size_bytes"] == 50


# --- License details and variant descriptors ---


class TestBuildLicenseDetails:
    """Tests for build_license_details() helper."""

    def test_cc0_metadata(self):
        meta = {
            "license": "CC0-1.0",
            "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
            "source": "met",
            "source_url": "https://www.metmuseum.org/art/collection/search/12345",
        }
        details = build_license_details(meta)
        assert details["type"] == "CC0-1.0"
        assert details["url"] == "https://creativecommons.org/publicdomain/zero/1.0/"
        assert details["source"] == "met"
        assert details["source_url"] == "https://www.metmuseum.org/art/collection/search/12345"

    def test_unsplash_metadata(self):
        meta = {
            "license": "Unsplash License",
            "license_url": "https://unsplash.com/license",
            "source": "unsplash",
            "source_url": "https://unsplash.com/photos/abc",
        }
        details = build_license_details(meta)
        assert details["type"] == "Unsplash License"
        assert details["url"] == "https://unsplash.com/license"
        assert details["source"] == "unsplash"

    def test_missing_fields_default_to_empty(self):
        details = build_license_details({})
        assert details["type"] == ""
        assert details["url"] == ""
        assert details["source"] == ""
        assert details["source_url"] == ""


class TestBuildVariants:
    """Tests for build_variants() helper."""

    def _make_image(self, width: int, height: int) -> Image.Image:
        return Image.new("RGB", (width, height), color="red")

    def test_returns_two_variants(self):
        stylized = self._make_image(1920, 1080)
        original = self._make_image(3840, 2160)
        variants = build_variants(stylized, b"s" * 100, original, b"o" * 200, "2025-07-14")
        assert len(variants) == 2

    def test_stylized_variant_fields(self):
        stylized = self._make_image(1920, 1080)
        original = self._make_image(3840, 2160)
        variants = build_variants(stylized, b"s" * 500, original, b"o" * 1000, "2025-07-14")
        v = variants[0]
        assert v["type"] == "stylized"
        assert v["format"] == "image/jpeg"
        assert v["width"] == 1920
        assert v["height"] == 1080
        # The declared MIME type and byte count describe the baseline JPEG.
        assert v["url"] == "/api/2025-07-14?format=jpeg"
        assert v["size_bytes"] == 500

    def test_original_variant_fields(self):
        stylized = self._make_image(1920, 1080)
        original = self._make_image(3840, 2160)
        variants = build_variants(stylized, b"s" * 500, original, b"o" * 1000, "2025-07-14")
        v = variants[1]
        assert v["type"] == "original"
        assert v["format"] == "image/jpeg"
        assert v["width"] == 3840
        assert v["height"] == 2160
        assert v["url"] == "/api/2025-07-14/original"
        assert v["size_bytes"] == 1000

    def test_url_uses_provided_date(self):
        img = self._make_image(100, 100)
        variants = build_variants(img, b"x", img, b"y", "2026-01-01")
        assert variants[0]["url"] == "/api/2026-01-01?format=jpeg"
        assert variants[1]["url"] == "/api/2026-01-01/original"


def _make_test_image(width=100, height=100) -> Image.Image:
    """Create a simple RGB test image."""
    return Image.new("RGB", (width, height), color=(128, 64, 32))


def _make_test_image_bytes(width=100, height=100) -> bytes:
    """Create JPEG bytes from a simple test image."""
    img = _make_test_image(width, height)
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=95)
    return buf.getvalue()


class TestExtractExif:
    """Tests for extract_exif() — EXIF metadata extraction from image bytes."""

    def test_extract_from_image_without_exif(self):
        """Plain JPEG with no EXIF should return an empty dict."""
        img_bytes = _make_test_image_bytes()
        result = extract_exif(img_bytes)
        assert isinstance(result, dict)
        assert len(result) == 0

    def test_extract_from_image_with_exif(self):
        """JPEG with embedded EXIF should have tags extracted."""
        img = _make_test_image()
        metadata = {"title": "Sunset Over Mountains", "artist": "Jane Doe",
                     "license": "CC0-1.0", "license_url": "https://example.com"}
        img_bytes = embed_exif(img, metadata)
        result = extract_exif(img_bytes)
        assert isinstance(result, dict)
        assert result.get("ImageDescription") == "Sunset Over Mountains"
        assert result.get("Artist") == "Jane Doe"
        assert "Copyright" in result

    def test_copyright_separator_survives_ascii_encoding(self):
        """EXIF Copyright is an ASCII tag: the separator must not become "?"."""
        img = _make_test_image()
        metadata = {"title": "T", "artist": "A", "license": "CC0-1.0",
                    "license_url": "https://creativecommons.org/publicdomain/zero/1.0/"}
        result = extract_exif(embed_exif(img, metadata))
        assert result["Copyright"] == (
            "CC0-1.0 - https://creativecommons.org/publicdomain/zero/1.0/"
        )

    def test_accented_credit_is_transliterated_not_replaced(self):
        """Accents and typographic punctuation fold to ASCII instead of "?"."""
        img = _make_test_image()
        metadata = {"title": "Café à Paris — l’Été", "artist": "Paul Cézanne"}
        result = extract_exif(embed_exif(img, metadata))
        assert result["ImageDescription"] == "Cafe a Paris - l'Ete"
        assert result["Artist"] == "Paul Cezanne"

    def test_extract_returns_strings(self):
        """All values in extracted EXIF dict should be strings."""
        img = _make_test_image()
        metadata = {"title": "Test", "artist": "Artist"}
        img_bytes = embed_exif(img, metadata)
        result = extract_exif(img_bytes)
        for key, val in result.items():
            assert isinstance(key, str)
            assert isinstance(val, str)


class TestEmbedExifDoesNotCopySourceTags:
    """The public JPEG used to inherit the source file's EXIF, GPS included."""

    @staticmethod
    def _source_with_private_tags() -> bytes:
        img = Image.new("RGB", (64, 48), (12, 34, 56))
        exif = img.getexif()
        exif[0x0112] = 6  # Orientation
        gps = exif.get_ifd(IFD.GPSInfo)
        gps[1] = "N"
        gps[2] = (37.0, 46.0, 30.0)
        gps[3] = "W"
        gps[4] = (122.0, 25.0, 10.0)
        exif.get_ifd(IFD.Exif)[0xA431] = "BODY-SERIAL-LEAK"
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=90, exif=exif.tobytes())
        return buf.getvalue()

    def test_published_jpeg_keeps_attribution_and_drops_gps_and_serial(self):
        from quality import open_rgb

        source = self._source_with_private_tags()
        assert b"BODY-SERIAL-LEAK" in source
        published = embed_exif(
            open_rgb(source),
            {"title": "Keep Me", "artist": "Ada", "license": "CC0-1.0"},
        )
        assert b"BODY-SERIAL-LEAK" not in published
        with Image.open(BytesIO(published)) as img:
            exif = img.getexif()
            assert exif.get(0x010E) == "Keep Me"
            assert exif.get(0x013B) == "Ada"
            assert not exif.get_ifd(IFD.GPSInfo)
            assert 0xA431 not in exif.get_ifd(IFD.Exif)
            # Orientation 6 would rotate the already-upright pixels again.
            assert exif.get(0x0112) in (None, 1)

    def test_metadata_json_does_not_publish_orientation_or_serial(self):
        result = extract_exif(self._source_with_private_tags())
        assert "Orientation" not in result
        assert "BodySerialNumber" not in result
        assert "GPSInfo" not in result


class TestStripExif:
    """Tests for strip_exif() — producing EXIF-free JPEG bytes."""

    def test_strip_returns_valid_jpeg(self):
        """strip_exif should return valid JPEG bytes."""
        img = _make_test_image()
        result = strip_exif(img)
        assert isinstance(result, bytes)
        assert len(result) > 0
        # Verify it's a valid JPEG
        reopened = Image.open(BytesIO(result))
        assert reopened.format == "JPEG"

    def test_strip_removes_exif(self):
        """strip_exif should produce an image with no EXIF metadata."""
        img = _make_test_image()
        metadata = {"title": "Secret Title", "artist": "Secret Artist",
                     "license": "CC0-1.0"}
        # First embed EXIF
        with_exif = embed_exif(img, metadata)
        # Verify EXIF is present
        assert len(extract_exif(with_exif)) > 0

        # Now strip
        img_with_exif = Image.open(BytesIO(with_exif))
        stripped = strip_exif(img_with_exif)
        stripped_exif = extract_exif(stripped)
        assert len(stripped_exif) == 0

    def test_strip_preserves_image_dimensions(self):
        """Stripped image should have same dimensions as original."""
        img = _make_test_image(200, 150)
        stripped = strip_exif(img)
        reopened = Image.open(BytesIO(stripped))
        assert reopened.size == (200, 150)
