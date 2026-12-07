# The supported generation interpreter. CI, the generate workflows, mise, and
# .python-version all pin 3.14; the 3.15 CI job is a report-only probe.
# UV_PYTHON_PREFERENCE=only-system below means this tag is the interpreter
# `uv run --script models/download_models.py` builds h5py for, and h5py 3.16
# publishes no cp315 wheel (it stops at cp314). A 3.15 base therefore source-
# builds h5py and fails without pkg-config and HDF5. Dependabot must not bump
# this tag; see the docker ignore in .github/dependabot.yml. The tag stays
# floating, same as the CI job's python:3.14-slim, so patch rebuilds of 3.14
# arrive without a digest PR. Only the uv image below is digest-pinned.
FROM python:3.14-slim

# uv pinned by tag and digest (Dependabot's docker ecosystem bumps both); the
# same 0.13 line as CI and pyproject.toml's required-version.
COPY --from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af /uv /uvx /bin/

# Deliberately NOT setting UV_LINK_MODE=copy. The dependency set is ~5 GB of
# CUDA wheels, and copy mode duplicates every byte of it from the uv cache into
# .venv, so the layer stores the payload twice. That cost 196s of the 269s
# build in #100 — the layer commit alone, measured from the build log. uv's
# default hardlink mode is correct here: at build time the cache and the venv
# are on one overlay filesystem, not separate ones.
#
# only-system: the base image already pins the interpreter this project wants,
# so uv should use it rather than downloading a managed CPython of its own.
ENV UV_PYTHON_PREFERENCE=only-system

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev

COPY models/download_models.py models/
RUN uv run --script models/download_models.py

COPY styles/ styles/
COPY src/ src/

# --no-sync: dependencies are already installed above, and without it `uv run`
# re-checks the lock on every container start, which needs network at runtime.
ENTRYPOINT ["uv", "run", "--no-sync", "python", "src/main.py"]
