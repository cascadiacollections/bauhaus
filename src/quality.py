"""Image quality scoring for source filtering and output evaluation.

Lightweight quality metrics evaluated on CPU using Pillow and NumPy.
Used to reject low-quality source images before style transfer and to
provide a cheap aesthetic signal for generated outputs.
"""

import sys
from io import BytesIO

import numpy as np
from PIL import Image, ImageFilter, ImageOps

# Minimum acceptable image dimensions (width or height).
MIN_DIMENSION = 512

# Minimum sharpness score (Laplacian variance).  Images below this
# threshold are likely too blurry to produce good stylized output.
MIN_SHARPNESS = 100.0

# Acceptable aspect-ratio range (width / height).
# Extremely tall or wide images don't look good as wallpapers.
MIN_ASPECT_RATIO = 0.5   # 1:2 portrait
MAX_ASPECT_RATIO = 3.0   # 3:1 panoramic

# Minimum ratio when a landscape-oriented image is required. The museum APIs
# have no equivalent of Unsplash's `orientation=landscape` parameter, so the
# shape constraint has to be enforced here or portrait-format paintings end up
# being published as wallpapers.
MIN_LANDSCAPE_ASPECT_RATIO = 1.0  # square or wider


def open_rgb(image_bytes: bytes) -> Image.Image:
    """Decode image bytes as an upright RGB image.

    EXIF Orientation is applied to the pixels. Published JPEGs do not carry
    the source EXIF (see ``embed_exif``), so leaving the pixels unrotated
    would display a sideways photo once that tag is gone. The landscape gate
    uses this too: a portrait stored as a landscape raster with
    ``Orientation=6`` has to be judged by the dimensions a viewer sees.
    """
    with Image.open(BytesIO(image_bytes)) as img:
        img.load()
        oriented = ImageOps.exif_transpose(img) or img
        rgb = oriented.convert("RGB")
        # convert() may return the same object. Copy so the result survives
        # the source image being closed.
        if rgb is img or rgb is oriented:
            rgb = rgb.copy()
        return rgb


def sharpness_score(image: Image.Image) -> float:
    """Estimate image sharpness via Laplacian-like edge energy.

    Applies a 3×3 edge-detection kernel and returns the variance of the
    result.  Higher values indicate sharper images.

    The image is down-sampled to 512px (longest side) before scoring to
    keep computation fast and resolution-independent.  Border pixels
    (which produce artifacts from the convolution kernel) are excluded.
    """
    w, h = image.size
    if w == 0 or h == 0:
        return 0.0

    img = image.convert("L")

    # Down-sample for consistent, fast scoring
    scale = min(512 / max(w, h), 1.0)
    if scale < 1.0:
        # max(1, ...): a 2000x3 image scales to height 0, and resize() raises.
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)

    # Exclude the 2px border to avoid convolution boundary artifacts. If
    # nothing remains after the crop, there is no interior to score.
    ew, eh = img.size
    if ew <= 4 or eh <= 4:
        return 0.0
    edges = img.filter(ImageFilter.FIND_EDGES).crop((2, 2, ew - 2, eh - 2))

    arr = np.asarray(edges, dtype=np.float32)
    return float(arr.var())


def check_resolution(image: Image.Image, min_dim: int = MIN_DIMENSION) -> bool:
    """Return True if both dimensions meet the minimum threshold."""
    w, h = image.size
    return w >= min_dim and h >= min_dim


def check_aspect_ratio(
    image: Image.Image,
    min_ratio: float = MIN_ASPECT_RATIO,
    max_ratio: float = MAX_ASPECT_RATIO,
) -> bool:
    """Return True if the aspect ratio is within an acceptable range."""
    w, h = image.size
    if h == 0:
        return False
    ratio = w / h
    return min_ratio <= ratio <= max_ratio


# Rows read per step by the full-frame scores below. A published image keeps
# its source dimensions, which for a museum scan can be tens of megapixels;
# converting that to float32 in one piece costs several hundred megabytes for a
# pair of means. A band of this many rows costs a few megabytes at any width.
_SCORE_BAND_ROWS = 256


def _row_bands(image: Image.Image):
    """Yield *image* as uint8 arrays of at most ``_SCORE_BAND_ROWS`` rows."""
    w, h = image.size
    for top in range(0, h, _SCORE_BAND_ROWS):
        yield np.asarray(image.crop((0, top, w, min(top + _SCORE_BAND_ROWS, h))))


def colorfulness_score(image: Image.Image) -> float:
    """Estimate color richness using a lightweight RGB variance heuristic."""
    rgb_image = image if image.mode == "RGB" else image.convert("RGB")
    sum_rg = 0.0
    sum_yb = 0.0
    pixels = 0
    for band in _row_bands(rgb_image):
        rgb = band.astype(np.float32)
        r = rgb[..., 0]
        g = rgb[..., 1]
        b = rgb[..., 2]

        rg = r - g
        yb = 0.5 * (r + g) - b
        sum_rg += float(np.sum(rg * rg, dtype=np.float64))
        sum_yb += float(np.sum(yb * yb, dtype=np.float64))
        pixels += rg.size
    if pixels == 0:
        return 0.0
    return float(np.sqrt(sum_rg / pixels + sum_yb / pixels))


def contrast_score(image: Image.Image) -> float:
    """Estimate perceptual contrast from grayscale standard deviation."""
    gray_image = image if image.mode == "L" else image.convert("L")
    # Gray levels are integers, so the two sums are exact.
    total = 0
    total_sq = 0
    pixels = 0
    for band in _row_bands(gray_image):
        gray = band.astype(np.int64)
        total += int(gray.sum())
        total_sq += int((gray * gray).sum())
        pixels += gray.size
    if pixels == 0:
        return 0.0
    mean = total / pixels
    return float(np.sqrt(max(total_sq / pixels - mean * mean, 0.0)))


def aesthetic_score(image: Image.Image, nima: bool = True) -> dict:
    """Score an image's aesthetics: cheap heuristics, plus NIMA when available.

    ``score`` is the heuristic 0–10 signal and keeps its meaning across every
    record ever published — it is deliberately *not* replaced by the NIMA mean,
    which lives alongside it as ``nima_mean`` / ``nima_std``. The two measure
    different things: the heuristics detect degenerate output (flat, blurred,
    washed out), while NIMA gives a learned aesthetic judgement trained on human
    ratings. ``method`` records which of them ran.

    NIMA is best-effort. Its weights are a separate download, and a scoring
    failure is never worth failing a day's publish over, so any error degrades
    to heuristics-only with a warning.
    """
    sharpness = sharpness_score(image)
    colorfulness = colorfulness_score(image)
    contrast = contrast_score(image)

    sharp_norm = min(1.0, sharpness / 500.0)
    color_norm = min(1.0, colorfulness / 80.0)
    contrast_norm = min(1.0, contrast / 80.0)
    score = 10.0 * (0.45 * sharp_norm + 0.30 * color_norm + 0.25 * contrast_norm)

    result = {
        "score": round(float(score), 2),
        "sharpness": round(float(sharpness), 2),
        "colorfulness": round(float(colorfulness), 2),
        "contrast": round(float(contrast), 2),
        "method": "heuristic-v1",
    }

    if nima:
        # Imported lazily: torch costs ~1 s to import, and --no-score runs
        # (and every consumer of the heuristics alone) should not pay it.
        try:
            from nima import score as nima_score

            nima_result = nima_score(image)
            result["nima_mean"] = nima_result["mean"]
            result["nima_std"] = nima_result["std"]
            result["method"] = "heuristic-v1+nima-mobilenet-v1"
        except Exception as exc:  # noqa: BLE001 — scoring must never fail a run
            print(f"  ⚠ NIMA scoring unavailable ({exc}) — heuristics only", file=sys.stderr)

    return result


def score_image(image: Image.Image, min_aspect_ratio: float = MIN_ASPECT_RATIO) -> dict:
    """Compute all quality metrics for an image.

    Args:
        image: Image to score.
        min_aspect_ratio: Lower bound on width / height. Pass
            ``MIN_LANDSCAPE_ASPECT_RATIO`` to reject portrait-format images.

    Returns a dict with individual scores and an overall ``pass`` bool.
    """
    w, h = image.size
    sharpness = sharpness_score(image)
    res_ok = check_resolution(image)
    ar_ok = check_aspect_ratio(image, min_ratio=min_aspect_ratio)
    sharp_ok = sharpness >= MIN_SHARPNESS

    return {
        "width": w,
        "height": h,
        "sharpness": round(sharpness, 2),
        "resolution_ok": res_ok,
        "aspect_ratio_ok": ar_ok,
        "sharpness_ok": sharp_ok,
        "pass": res_ok and ar_ok and sharp_ok,
    }
