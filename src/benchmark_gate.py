"""Fail CI when generation benchmark metrics exceed configured thresholds."""

import argparse
import json
import sys
from math import isfinite
from pathlib import Path


def parse_threshold(value: str) -> float:
    threshold = float(value)
    if not isfinite(threshold) or threshold < 0:
        raise argparse.ArgumentTypeError("must be finite and non-negative")
    return threshold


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
        payload = json.loads(metrics_path.read_text(encoding="utf-8"))
        total = payload["total_sec"]
        style_transfer = payload["timings_sec"]["style_transfer"]
        if isinstance(total, bool) or isinstance(style_transfer, bool):
            raise ValueError("benchmark timings cannot be booleans")
        total = float(total)
        style_transfer = float(style_transfer)
        for name, duration in (("total_sec", total), ("timings_sec.style_transfer", style_transfer)):
            if not isfinite(duration) or duration < 0:
                raise ValueError(f"{name} must be finite and non-negative")
        if style_transfer > total:
            raise ValueError("timings_sec.style_transfer cannot exceed total_sec")
    except (KeyError, OSError, OverflowError, TypeError, ValueError) as exc:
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
