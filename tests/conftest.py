"""Shared fixtures for bauhaus tests."""

import os
import sys
from pathlib import Path

from hypothesis import HealthCheck, settings

_ROOT = Path(__file__).resolve().parent

# Add src/ to sys.path so tests can import source modules directly, and this
# directory so tests can import helpers.py.
sys.path.insert(0, str(_ROOT.parent / "src"))
sys.path.insert(0, str(_ROOT))

# Hypothesis profiles for the property tests in test_fuzz_*.py.
#
# "quick" is what `uv run pytest` and CI run: derandomized, so the examples are
# a pure function of the test code and a red run reproduces anywhere, and
# small enough to sit inside the normal suite. "fuzz" is for hunting: random
# examples, a budget set by HYPOTHESIS_MAX_EXAMPLES, and failures saved in
# .hypothesis/ so they are replayed first next time. Select it with
# HYPOTHESIS_PROFILE=fuzz (`just fuzz` does).
#
# No deadline and no too_slow health check in either: the properties decode
# and encode images, and a slow shared runner must not turn that into a failure.
_NOT_TIMED = [HealthCheck.too_slow]
settings.register_profile(
    "quick",
    max_examples=100,
    derandomize=True,
    database=None,
    deadline=None,
    suppress_health_check=_NOT_TIMED,
    print_blob=True,
)
settings.register_profile(
    "fuzz",
    max_examples=int(os.environ.get("HYPOTHESIS_MAX_EXAMPLES", "5000")),
    deadline=None,
    suppress_health_check=_NOT_TIMED,
    print_blob=True,
)
settings.load_profile(os.environ.get("HYPOTHESIS_PROFILE", "quick"))
