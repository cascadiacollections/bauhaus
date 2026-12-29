"""Tests for benchmark_gate.py — regression safeguards for benchmark thresholds."""

import json
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize("max_total", ["3.0", "3_0e-1"])
def test_benchmark_gate_passes_when_within_threshold(tmp_path, max_total):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(json.dumps({
        "total_sec": 2.5,
        "timings_sec": {"style_transfer": 0.8},
    }), encoding="utf-8")

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    exit_code = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        "--max-total",
        max_total,
        "--max-style-transfer",
        "1.0",
    ], capture_output=True, text=True, check=False)

    assert exit_code.returncode == 0
    assert "Benchmark gate passed." in exit_code.stdout


def test_benchmark_gate_fails_when_threshold_exceeded(tmp_path):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(json.dumps({
        "total_sec": 4.0,
        "timings_sec": {"style_transfer": 1.2},
    }), encoding="utf-8")

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    exit_code = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        "--max-total",
        "3.0",
        "--max-style-transfer",
        "1.0",
    ], capture_output=True, text=True, check=False)

    assert exit_code.returncode == 1
    assert "Benchmark gate failed:" in exit_code.stderr


@pytest.mark.parametrize(("total", "style_transfer", "max_total", "max_style", "message"), [
    ("0.3", "0.2", "0.29999999999999999", "1", "exceeded max_total"),
    ("1", "0.3", "2", "0.29999999999999999", "exceeded max_style_transfer"),
    ("0.3", "0.30000000000000001", "2", "1", "style_transfer cannot exceed total_sec"),
])
def test_benchmark_gate_compares_unrounded_values(
    tmp_path, total, style_transfer, max_total, max_style, message,
):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(
        f'{{"total_sec": {total}, "timings_sec": {{"style_transfer": {style_transfer}}}}}',
        encoding="utf-8",
    )

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    result = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        "--max-total",
        max_total,
        "--max-style-transfer",
        max_style,
    ], capture_output=True, text=True, check=False)

    assert result.returncode == 1
    assert message in result.stderr


@pytest.mark.parametrize("payload", [
    {"total_sec": False, "timings_sec": {"style_transfer": 0.8}},
    {"total_sec": 2.5, "timings_sec": {"style_transfer": True}},
    {"total_sec": "2.5", "timings_sec": {"style_transfer": 0.8}},
    {"total_sec": 2.5, "timings_sec": {"style_transfer": "0.8"}},
    {"timings_sec": {"style_transfer": 0.8}},
    {"total_sec": 2.5, "timings_sec": {}},
    {"total_sec": float("nan"), "timings_sec": {"style_transfer": 0.8}},
    {"total_sec": 2.5, "timings_sec": {"style_transfer": -1.0}},
    {"total_sec": 0.5, "timings_sec": {"style_transfer": 0.8}},
])
def test_benchmark_gate_rejects_invalid_timings(tmp_path, payload):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(json.dumps(payload), encoding="utf-8")

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    result = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        "--max-total",
        "3.0",
        "--max-style-transfer",
        "1.0",
    ], capture_output=True, text=True, check=False)

    assert result.returncode == 1
    assert "Invalid benchmark metrics:" in result.stderr


@pytest.mark.parametrize(("total", "style_transfer", "field"), [
    ("-1e-400", "0", "total_sec"),
    ("1", "-1e-400", "timings_sec.style_transfer"),
])
def test_benchmark_gate_rejects_negative_timings_that_underflow(tmp_path, total, style_transfer, field):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(
        f'{{"total_sec": {total}, "timings_sec": {{"style_transfer": {style_transfer}}}}}',
        encoding="utf-8",
    )

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    result = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        "--max-total",
        "3.0",
        "--max-style-transfer",
        "1.0",
    ], capture_output=True, text=True, check=False)

    assert result.returncode == 1
    assert f"Invalid benchmark metrics: {field} must be finite and non-negative" in result.stderr


@pytest.mark.parametrize("option", ["--max-total", "--max-style-transfer"])
@pytest.mark.parametrize(("threshold", "diagnostic"), [
    ("nan", "must be finite and non-negative"),
    ("inf", "must be finite and non-negative"),
    ("-1", "must be finite and non-negative"),
    ("-1e-400", "must be finite and non-negative"),
    ("_10", "must be a number"),
    ("1__0", "must be a number"),
    ("10_", "must be a number"),
])
def test_benchmark_gate_rejects_invalid_thresholds(tmp_path, option, threshold, diagnostic):
    metrics = tmp_path / "metrics.json"
    metrics.write_text(json.dumps({
        "total_sec": 4.0,
        "timings_sec": {"style_transfer": 1.2},
    }), encoding="utf-8")

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    limits = {"--max-total": "10.0", "--max-style-transfer": "10.0"}
    limits[option] = threshold
    result = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(metrics),
        f"--max-total={limits['--max-total']}",
        f"--max-style-transfer={limits['--max-style-transfer']}",
    ], capture_output=True, text=True, check=False)

    assert result.returncode == 2
    assert f"argument {option}: {diagnostic}" in result.stderr


def test_benchmark_gate_reports_missing_file(tmp_path):
    missing = tmp_path / "missing.json"

    script = Path(__file__).resolve().parents[1] / "src" / "benchmark_gate.py"
    exit_code = subprocess.run([
        sys.executable,
        str(script),
        "--metrics",
        str(missing),
        "--max-total",
        "10.0",
        "--max-style-transfer",
        "10.0",
    ], capture_output=True, text=True, check=False)

    assert exit_code.returncode == 1
    assert "Metrics file not found" in exit_code.stderr
