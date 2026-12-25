"""Fail CI when generation benchmark metrics exceed configured thresholds."""

import argparse
import json
import sys
from decimal import Decimal, InvalidOperation
from math import isfinite
from pathlib import Path


def parse_threshold(value: str) -> float:
    threshold = float(value)
    try:
        # Compare the original value because a negative float can underflow to -0.0.
        if not isfinite(threshold) or Decimal(value) < 0:
            raise argparse.ArgumentTypeError("must be finite and non-negative")
    except InvalidOperation as exc:
        raise argparse.ArgumentTypeError("must be a number") from exc
    return threshold


def parse_duration(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise ValueError(f"{name} must be a JSON number")
    duration = float(value)
    # Check the decoded decimal before float rounding can hide a negative value.
    if not isfinite(duration) or value < 0:
        raise ValueError(f"{name} must be finite and non-negative")
    return duration


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate bauhaus benchmark metrics thresholds")
    parser.add_argument("--metrics", required=True, help="Path to metrics JSON produced by src/main.py")
    parser.add_argument("--max-total", type=parse_threshold, required=True,
                        help="Max allowed total runtime (seconds)")
    parser.add_argument("--max-style-transfer", type=parse_threshold, required=True,
                        help="Max allowed style transfer runtime (seconds)")
    args = parser.parse_args()

    metrics_path = Path(args.metrics)
    if not metrics_path.exists():
        print(f"Metrics file not found: {metrics_path}", file=sys.stderr)
        return 1

    try:
        payload = json.loads(metrics_path.read_text(encoding="utf-8"), parse_float=Decimal)
        total = parse_duration(payload["total_sec"], "total_sec")
        style_transfer = parse_duration(
            payload["timings_sec"]["style_transfer"], "timings_sec.style_transfer",
        )
        if style_transfer > total:
            raise ValueError("timings_sec.style_transfer cannot exceed total_sec")
    except (InvalidOperation, KeyError, OSError, OverflowError, TypeError, ValueError) as exc:
        print(f"Invalid benchmark metrics: {exc}", file=sys.stderr)
        return 1

    print(f"Benchmark metrics: total_sec={total:.3f}, style_transfer_sec={style_transfer:.3f}")

    errors: list[str] = []
    if total > args.max_total:
        errors.append(f"total_sec {total:.3f} exceeded max_total {args.max_total:.3f}")
    if style_transfer > args.max_style_transfer:
        errors.append(
            f"style_transfer {style_transfer:.3f} exceeded "
            f"max_style_transfer {args.max_style_transfer:.3f}"
        )

    if errors:
        print("Benchmark gate failed:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    print("Benchmark gate passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
