"""End-to-end orchestration tests for main().

main() is where the pipeline's ordering, gating and plumbing live, and it was
the largest wholly untested surface in the project: every module it calls had
unit tests, but nothing exercised the sequence that wires them together. These
tests patch the expensive leaves (network, model, GitHub publishing) and assert on what main()
does with them.
"""

import json
import os
import sys
from datetime import date
from io import BytesIO
from itertools import count
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from PIL import Image

import main as main_mod
from fetch import Artwork
from upload import AlreadyPublishedError

# Environment variables main() reads that would otherwise leak in from the
# developer's shell and change what these tests exercise.
_CONTROLLED_ENV = frozenset({
    "GPG_KEY_ID", "GPG_PASSPHRASE", "GPG_PRIVATE_KEY",
    "STYLE_MODE", "LANDSCAPES_ONLY", "MEMORY_PROFILE",
    "GENERATE_VARIANTS", "MAX_SIZE", "METRICS_OUT", "METRICS_LABEL",
    "ALLOW_UNSPLASH_FALLBACK", "GITHUB_ACTIONS",
})


def _jpeg(width: int = 400, height: int = 300) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), (90, 120, 160)).save(buf, format="JPEG", quality=70)
    return buf.getvalue()


def _artwork() -> Artwork:
    return Artwork(
        title="A Wide Valley",
        artist="Test Painter",
        date="1889",
        source="met",
        source_url="https://www.metmuseum.org/art/collection/search/1",
        image_bytes=_jpeg(),
    )


class _Harness:
    """Patches every expensive dependency of main() and records the calls."""

    def __init__(self, argv: list[str], env: dict[str, str] | None = None):
        self.argv = ["main.py", *argv]
        self.env = env or {}
        self.upload = MagicMock(return_value={"stylized": "stylized/2026/01/02.jpg"})
        self.sign = MagicMock(return_value=b"-----BEGIN PGP SIGNATURE-----")
        self.fetch = MagicMock(return_value=_artwork())
        self.ensure_models = MagicMock()
        # Default: the date is free. Give it a side_effect of
        # AlreadyPublishedError to exercise the preflight rejection.
        self.assert_unpublished = MagicMock()

    def __enter__(self):
        style_img = Image.new("RGB", (256, 256), (200, 60, 40))
        stylized = Image.new("RGB", (400, 300), (30, 90, 150))

        transfer = MagicMock()
        transfer.transfer.return_value = stylized

        # Start from the real environment minus every variable these tests care
        # about, so a developer's exported GPG_* or STYLE_MODE cannot change the
        # result, then layer this case's values on top.
        env = {k: v for k, v in os.environ.items() if k not in _CONTROLLED_ENV}
        env.update(self.env)

        self._patches = [
            patch.object(sys, "argv", self.argv),
            patch.dict(os.environ, env, clear=True),
            patch.object(main_mod, "fetch_artwork", self.fetch),
            patch.object(main_mod, "pick_style", return_value=(style_img, {"style_title": "Rain"})),
            patch.object(main_mod, "ensure_models", self.ensure_models),
            patch.object(main_mod, "StyleTransfer", MagicMock(return_value=transfer)),
            patch.object(main_mod, "upload", self.upload),
            patch.object(main_mod, "assert_unpublished", self.assert_unpublished),
            patch.object(main_mod, "sign_metadata", self.sign),
            patch.object(main_mod, "utc_today", return_value=date(2026, 1, 2)),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()
        return False


class TestMainOrchestration:
    def test_uploads_with_the_fetched_and_stylized_artwork(self):
        with _Harness(["--source", "met"]) as h:
            main_mod.main()

        assert h.upload.call_count == 1
        kwargs = h.upload.call_args.kwargs
        args = h.upload.call_args.args
        metadata = args[2]
        assert metadata["title"] == "A Wide Valley"
        assert metadata["style_title"] == "Rain"
        assert metadata["license"] == "CC0-1.0"
        assert kwargs["today"] == date(2026, 1, 2)

    def test_models_are_ensured_before_style_transfer(self):
        """A missing or corrupt weight file must surface before the GPU work."""
        with _Harness([]) as h:
            main_mod.main()
        assert h.ensure_models.call_count == 1

    def test_source_flag_reaches_the_fetcher(self):
        with _Harness(["--source", "artic"]) as h:
            main_mod.main()
        assert h.fetch.call_args.args[0] == "artic"

    def test_landscapes_only_defaults_on(self):
        with _Harness([]) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["landscapes_only"] is True

    def test_any_subject_disables_the_landscape_filter(self):
        with _Harness(["--any-subject"]) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["landscapes_only"] is False

    def test_emergency_fallback_defaults_off(self):
        with _Harness([]) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["emergency_fallback"] is False

    def test_emergency_fallback_enabled_by_env_var(self):
        with _Harness([], env={"ALLOW_UNSPLASH_FALLBACK": "true"}) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["emergency_fallback"] is True

    @pytest.mark.parametrize("name", [
        "STYLE_MODE", "LANDSCAPES_ONLY", "ALLOW_UNSPLASH_FALLBACK",
        "MEMORY_PROFILE", "GENERATE_VARIANTS",
    ])
    def test_invalid_environment_setting_stops_before_any_work(self, name, capsys):
        with _Harness([], env={name: "flase"}) as h, pytest.raises(SystemExit) as exc:
            main_mod.main()
        assert exc.value.code == 2
        assert "error:" in capsys.readouterr().err
        assert h.assert_unpublished.call_count == 0
        assert h.fetch.call_count == 0

    @pytest.mark.parametrize("value, expected", [
        ("0", False), ("off", False), ("False", False), ("1", True), ("true", True),
    ])
    def test_boolean_environment_spellings(self, value, expected):
        env = {"LANDSCAPES_ONLY": value, "ALLOW_UNSPLASH_FALLBACK": value}
        with _Harness([], env=env) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["landscapes_only"] is expected
        assert h.fetch.call_args.kwargs["emergency_fallback"] is expected

    def test_blank_environment_settings_mean_unset(self):
        """A manual dispatch passes ALLOW_UNSPLASH_FALLBACK as an empty string."""
        names = ("STYLE_MODE", "LANDSCAPES_ONLY", "ALLOW_UNSPLASH_FALLBACK",
                 "MEMORY_PROFILE", "GENERATE_VARIANTS")
        with _Harness([], env=dict.fromkeys(names, "")) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["landscapes_only"] is True
        assert h.fetch.call_args.kwargs["emergency_fallback"] is False
        assert h.upload.call_args.kwargs["variants"]

    @pytest.mark.parametrize("scheduled", [True, False])
    def test_generate_workflow_environment(self, scheduled):
        """The values .github/workflows/generate.yml passes today."""
        env = {
            "STYLE_MODE": "curated", "LANDSCAPES_ONLY": "true",
            "MEMORY_PROFILE": "balanced", "MAX_SIZE": "1536", "GENERATE_VARIANTS": "true",
            "ALLOW_UNSPLASH_FALLBACK": "true" if scheduled else "",
        }
        with _Harness(["--source", "met"], env=env) as h:
            main_mod.main()
        assert h.fetch.call_args.kwargs["landscapes_only"] is True
        assert h.fetch.call_args.kwargs["emergency_fallback"] is scheduled
        assert h.upload.call_args.kwargs["variants"]

    def test_dry_run_never_uploads(self, tmp_path):
        with _Harness(["--dry-run"]) as h, patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            main_mod.main()
        assert h.upload.call_count == 0
        assert (tmp_path / "stylized.jpg").exists()
        assert (tmp_path / "metadata.json").exists()

    def test_benchmark_metrics_keep_submillisecond_precision(self, tmp_path):
        metrics = tmp_path / "metrics.json"
        tick_seconds = 0.0012345
        ticks = count()
        clock = SimpleNamespace(perf_counter=lambda: next(ticks) * tick_seconds)
        with (
            _Harness(["--dry-run", "--no-score", "--metrics-out", str(metrics)]),
            patch.object(main_mod, "OUTPUT_DIR", tmp_path),
            patch.object(main_mod, "time", clock),
        ):
            main_mod.main()

        payload = json.loads(metrics.read_text(encoding="utf-8"))
        assert payload["timings_sec"]["style_transfer"] == pytest.approx(tick_seconds)
        assert payload["total_sec"] == pytest.approx((next(ticks) - 1) * tick_seconds)

    def test_overwrite_flag_is_plumbed_through(self):
        with _Harness(["--overwrite"]) as h:
            main_mod.main()
        assert h.upload.call_args.kwargs["overwrite"] is True

    def test_overwrite_defaults_off(self):
        with _Harness([]) as h:
            main_mod.main()
        assert h.upload.call_args.kwargs["overwrite"] is False

    def test_already_published_exits_nonzero(self):
        with _Harness([]) as h:
            h.upload.side_effect = AlreadyPublishedError("2026-01-02 is already published")
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 1


class TestPreflight:
    """The write-once check runs before the work, not after it.

    upload() still holds the authoritative check — it is what narrows the race
    window — but reaching it costs a fetch, a style transfer and a full variant
    encode. On a collision all of that is thrown away.
    """

    def test_preflight_runs_before_the_fetch(self):
        with _Harness([]) as h:
            h.assert_unpublished.side_effect = AlreadyPublishedError("2026-01-02 …")
            with pytest.raises(SystemExit):
                main_mod.main()
        assert h.fetch.call_count == 0
        assert h.upload.call_count == 0

    def test_preflight_uses_the_same_date_as_the_upload(self):
        """One date for both checks, or a run across midnight UTC publishes over itself."""
        with _Harness([]) as h:
            main_mod.main()
        assert h.assert_unpublished.call_args.args[0] == date(2026, 1, 2)
        assert h.upload.call_args.kwargs["today"] == date(2026, 1, 2)

    def test_overwrite_still_runs_the_preflight(self):
        """Immutable releases can't be overwritten, so --overwrite must fail early too."""
        with _Harness(["--overwrite"]) as h:
            main_mod.main()
        assert h.assert_unpublished.call_count == 1
        assert h.assert_unpublished.call_args.kwargs["overwrite"] is True
        assert h.upload.call_count == 1

    def test_overwrite_of_published_date_fails_before_work(self):
        with _Harness(["--overwrite"]) as h:
            h.assert_unpublished.side_effect = AlreadyPublishedError("immutable")
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 1
        assert h.upload.call_count == 0

    def test_dry_run_never_touches_r2(self, tmp_path):
        """A dry run has no GitHub token to preflight with."""
        with _Harness(["--dry-run"]) as h, patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            main_mod.main()
        assert h.assert_unpublished.call_count == 0


class TestSkipIfPublished:
    """A scheduled run that finds the date published is a no-op, not a failure.

    The morning after publishing became write-once, an evening dispatch had
    already claimed the UTC date and the cron run went red — a red X and a
    high-priority page for a day whose art existed and was being served.
    """

    def test_skip_exits_zero_on_preflight_collision(self):
        with _Harness(["--skip-if-published"]) as h:
            h.assert_unpublished.side_effect = AlreadyPublishedError("2026-01-02 …")
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 0
        assert h.upload.call_count == 0

    def test_skip_exits_zero_when_upload_loses_the_race(self):
        """The preflight can pass and a concurrent generator still win."""
        with _Harness(["--skip-if-published"]) as h:
            h.upload.side_effect = AlreadyPublishedError("2026-01-02 …")
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 0

    def test_without_the_flag_a_collision_still_fails(self):
        """A manual dispatch asked for a publish; not getting one is an error."""
        with _Harness([]) as h:
            h.assert_unpublished.side_effect = AlreadyPublishedError("2026-01-02 …")
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 1

    def test_skip_does_not_suppress_an_unpublished_run(self):
        """The flag only changes the collision path — a free date still publishes."""
        with _Harness(["--skip-if-published"]) as h:
            main_mod.main()
        assert h.upload.call_count == 1

    def test_overwrite_and_skip_are_mutually_exclusive(self):
        """Contradictory intents: publish over it, versus stand down for it."""
        with _Harness(["--overwrite", "--skip-if-published"]):
            with pytest.raises(SystemExit) as exc:
                main_mod.main()
        assert exc.value.code == 2

    def test_signed_bytes_are_the_uploaded_bytes(self):
        """The signature must cover exactly the JSON that gets published."""
        with _Harness([], env={"GPG_KEY_ID": "ABC123"}) as h:
            main_mod.main()

        signed_text = h.sign.call_args.args[0]
        uploaded_metadata = h.upload.call_args.args[2]
        from upload import prepare_metadata_for_upload, serialize_metadata
        expected = serialize_metadata(
            prepare_metadata_for_upload(uploaded_metadata, today=date(2026, 1, 2)),
        ).decode()
        assert signed_text == expected
        assert h.upload.call_args.kwargs["metadata_sig"] == b"-----BEGIN PGP SIGNATURE-----"


class TestGpgGating:
    """Signing must engage for the configuration the README tells people to use."""

    def test_signs_with_private_key_alone(self):
        """The README's recipe yields a passphrase-less default key: no id, no passphrase.

        Gating on key id or passphrase meant following the README imported a
        key and then never signed with it.
        """
        with _Harness([], env={"GPG_PRIVATE_KEY": "-----BEGIN PGP PRIVATE KEY BLOCK-----"}) as h:
            main_mod.main()
        assert h.sign.call_count == 1
        assert h.sign.call_args.kwargs["key_id"] is None
        assert h.sign.call_args.kwargs["passphrase"] is None

    def test_signs_with_key_id(self):
        with _Harness([], env={"GPG_KEY_ID": "DEADBEEF"}) as h:
            main_mod.main()
        assert h.sign.call_count == 1
        assert h.sign.call_args.kwargs["key_id"] == "DEADBEEF"

    def test_key_id_loses_surrounding_whitespace(self):
        """A newline pasted into the GPG_KEY_ID secret must not leave the day unsigned."""
        with _Harness([], env={"GPG_KEY_ID": " DEADBEEF\n"}) as h:
            main_mod.main()
        assert h.sign.call_args.kwargs["key_id"] == "DEADBEEF"

    def test_signs_with_passphrase_only(self):
        with _Harness([], env={"GPG_PASSPHRASE": "hunter2"}) as h:
            main_mod.main()
        assert h.sign.call_count == 1

    def test_no_gpg_config_means_no_signature(self):
        with _Harness([]) as h:
            main_mod.main()
        assert h.sign.call_count == 0
        assert h.upload.call_args.kwargs["metadata_sig"] is None

    def test_failed_signing_does_not_abort_the_run(self):
        """sign_metadata() returns None on failure; publishing must continue."""
        with _Harness([], env={"GPG_KEY_ID": "DEADBEEF"}) as h:
            h.sign.return_value = None
            main_mod.main()
        assert h.upload.call_count == 1
        assert h.upload.call_args.kwargs["metadata_sig"] is None

    @pytest.mark.parametrize("signature", [None, b"sig"])
    def test_unsigned_day_is_flagged_on_the_actions_run(self, signature, capsys):
        env = {"GPG_KEY_ID": "DEADBEEF", "GITHUB_ACTIONS": "true"}
        with _Harness([], env=env) as h:
            h.sign.return_value = signature
            main_mod.main()
        warned = "::warning title=Metadata not signed::" in capsys.readouterr().out
        assert warned == (signature is None)


class TestRunDateConsistency:
    """Everything a run publishes must belong to the one date it captured."""

    def test_style_follows_the_run_date_across_utc_midnight(self):
        """A run that starts at 23:59 UTC on 2026-12-31 publishes as 2026-12-31.

        The fetch can take minutes (retries back off up to 20 s each), so the
        clock may read 2027-01-01 by the time the style is picked. The style
        rotation must still use the run's date, or the day's style is decided
        by how long the museum took to answer.
        """
        real_pick_style = main_mod.pick_style
        run_date, next_day = date(2026, 12, 31), date(2027, 1, 1)
        styles = main_mod.load_styles_manifest()
        expected = styles[run_date.timetuple().tm_yday % len(styles)]["title"]
        assert expected != styles[next_day.timetuple().tm_yday % len(styles)]["title"]

        # The first clock read is the run date; every later one is past midnight.
        with (
            _Harness([]) as h,
            patch.object(main_mod, "utc_today", side_effect=[run_date] + [next_day] * 10),
            patch.object(main_mod, "pick_style", real_pick_style),
        ):
            main_mod.main()

        metadata = h.upload.call_args.args[2]
        assert h.upload.call_args.kwargs["today"] == run_date
        assert metadata["style_title"] == expected

    def test_manifest_lists_the_stripped_jpeg_without_other_variants(self, tmp_path):
        """MEMORY_PROFILE=low-memory turns variants off but keeps --strip on.

        The stripped JPEG is still generated and published, so the manifest
        (the srcset helper) must still list it.
        """
        with _Harness(["--no-variants"]) as h, patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            main_mod.main()

        manifest = h.upload.call_args.kwargs["manifest"]
        assert h.upload.call_args.kwargs["stripped_bytes"]
        formats = [v["format"] for v in manifest["variants"]]
        assert "stripped-jpeg" in formats

    def test_no_strip_omits_stripped_variant_even_when_variants_are_enabled(self):
        with _Harness(["--no-strip"]) as h:
            main_mod.main()

        kwargs = h.upload.call_args.kwargs
        assert kwargs["stripped_bytes"] is None
        assert "stripped.jpg" not in kwargs["variants"]
        formats = [v["format"] for v in kwargs["manifest"]["variants"]]
        assert "stripped-jpeg" not in formats

    def test_dry_run_no_strip_does_not_write_stripped_file(self, tmp_path):
        with _Harness(["--dry-run", "--no-strip"]), patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            main_mod.main()

        assert (tmp_path / "stylized.jpg").exists()
        assert not (tmp_path / "stylized.stripped.jpg").exists()

    @pytest.mark.parametrize("strip", [True, False])
    def test_repeated_dry_run_removes_only_variants_omitted_from_the_new_manifest(self, tmp_path, strip):
        notes = tmp_path / "stylized.notes"
        notes.write_text("keep me", encoding="utf-8")
        with patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            with _Harness(["--dry-run", "--no-score"]):
                main_mod.main()
            assert (tmp_path / "stylized.progressive.jpg").is_file()
            assert (tmp_path / "stylized.stripped.jpg").is_file()

            flags = ["--dry-run", "--no-score", "--no-variants"]
            if not strip:
                flags.append("--no-strip")
            with _Harness(flags):
                main_mod.main()

        manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
        assert [item["format"] for item in manifest["variants"]] == (
            ["jpeg", "stripped-jpeg"] if strip else ["jpeg"]
        )
        expected = {"stylized.notes"}
        if strip:
            expected.add("stylized.stripped.jpg")
        assert {p.name for p in tmp_path.glob("stylized.*") if p.name != "stylized.jpg"} == expected
        assert notes.read_text(encoding="utf-8") == "keep me"

    def test_unsigned_dry_run_removes_the_previous_signature(self, tmp_path):
        """A signature left from an earlier run does not match the new metadata."""
        with patch.object(main_mod, "OUTPUT_DIR", tmp_path):
            with _Harness(["--dry-run", "--no-score"], env={"GPG_KEY_ID": "DEADBEEF"}):
                main_mod.main()
            assert (tmp_path / "metadata.json.sig").is_file()

            with _Harness(["--dry-run", "--no-score"]):
                main_mod.main()

        assert (tmp_path / "metadata.json").is_file()
        assert not (tmp_path / "metadata.json.sig").exists()
