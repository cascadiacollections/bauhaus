"""Property tests for everything that touches image bytes from a source.

The image a museum serves is as external as its JSON. These properties feed
the decoder, the quality gate, the EXIF reader and the encoders valid images
in every mode and shape, real files with their bytes damaged, and EXIF blocks
with corrupt directories, and require that each either does its job or
refuses in the one way its caller handles.
"""

import math
import struct
import warnings
from io import BytesIO

from fuzzing import IMAGE_MODES, awkward_text, budget, encode, images, mutated
from hypothesis import assume, given
from hypothesis import strategies as st
from PIL import Image
from PIL.ExifTags import IFD
from PIL.TiffImagePlugin import IFDRational

import fetch
import main
import postprocess
from quality import (
    MAX_ASPECT_RATIO,
    MIN_ASPECT_RATIO,
    MIN_DIMENSION,
    MIN_SHARPNESS,
    aesthetic_score,
    check_aspect_ratio,
    colorfulness_score,
    contrast_score,
    open_rgb,
    score_image,
    sharpness_score,
)
from variants import generate_variants

# Tag IDs, so that the strategies below do not depend on Pillow's name tables.
_ORIENTATION, _MAKE, _MODEL, _SOFTWARE, _DESCRIPTION, _ARTIST = 0x0112, 0x010F, 0x0110, 0x0131, 0x010E, 0x013B
_X_RESOLUTION, _RESOLUTION_UNIT, _BODY_SERIAL = 0x011A, 0x0128, 0xA431
_EXPOSURE_TIME, _F_NUMBER, _ISO, _DATE_ORIGINAL, _LENS_MODEL, _FOCAL_LENGTH = (
    0x829A,
    0x829D,
    0x8827,
    0x9003,
    0xA434,
    0x920A,
)
_MAKER_NOTE, _USER_COMMENT = 0x927C, 0x9286

_ascii = st.text(st.characters(min_codepoint=32, max_codepoint=126), max_size=24)
_exif_text = st.one_of(_ascii, awkward_text)
_short = st.integers(min_value=0, max_value=65535)
_rational = st.builds(
    IFDRational,
    st.integers(min_value=0, max_value=2**32 - 1),
    st.integers(min_value=0, max_value=2**32 - 1),
)


def _optional(fields: dict[int, st.SearchStrategy]) -> st.SearchStrategy[dict]:
    return st.fixed_dictionaries({}, optional=fields)


base_ifd = _optional(
    {
        _ORIENTATION: st.integers(min_value=0, max_value=9) | _short,
        _MAKE: _exif_text,
        _MODEL: _exif_text,
        _SOFTWARE: _exif_text,
        _DESCRIPTION: _exif_text,
        _ARTIST: _exif_text,
        _X_RESOLUTION: _rational,
        _RESOLUTION_UNIT: _short,
    }
)
exif_ifd = _optional(
    {
        _EXPOSURE_TIME: _rational,
        _F_NUMBER: _rational,
        _ISO: _short,
        _DATE_ORIGINAL: _exif_text,
        _LENS_MODEL: _exif_text,
        _FOCAL_LENGTH: _rational,
        _BODY_SERIAL: _exif_text,
        _MAKER_NOTE: st.binary(max_size=24),
        _USER_COMMENT: st.binary(max_size=24),
    }
)
gps_ifd = _optional(
    {
        1: st.sampled_from(["N", "S"]),
        2: st.tuples(_rational, _rational, _rational),
        3: st.sampled_from(["E", "W"]),
        4: st.tuples(_rational, _rational, _rational),
    }
)


@st.composite
def exif_blocks(draw: st.DrawFn) -> bytes:
    """A serialised EXIF block with base, Exif and GPS directories."""
    exif = Image.Exif()
    for tag, value in draw(base_ifd).items():
        exif[tag] = value
    for ifd, entries in ((IFD.Exif, draw(exif_ifd)), (IFD.GPSInfo, draw(gps_ifd))):
        if entries:
            exif.get_ifd(ifd).update(entries)
    try:
        return exif.tobytes()
    except struct.error, UnicodeEncodeError, TypeError, ValueError, OverflowError:
        # Pillow cannot write this combination; that is not what is under test.
        assume(False)
        raise


@st.composite
def damaged_exif(draw: st.DrawFn) -> bytes:
    """An EXIF block whose bytes have been overwritten: offsets, counts and types that lie."""
    block = bytearray(draw(exif_blocks()))
    for _ in range(draw(st.integers(min_value=1, max_value=6))):
        at = draw(st.integers(min_value=6, max_value=max(len(block) - 1, 6)))
        if at < len(block):
            block[at] = draw(st.sampled_from([0x00, 0x01, 0x02, 0x7F, 0x80, 0xFF]) | st.integers(0, 255))
    return bytes(block)


@st.composite
def jpegs_with_exif(draw: st.DrawFn, blocks: st.SearchStrategy[bytes] | None = None) -> bytes:
    image = draw(images(modes=("RGB", "L"), max_side=24))
    return encode(image, "JPEG", exif=draw(exif_blocks() if blocks is None else blocks))


@st.composite
def encoded_images(draw: st.DrawFn) -> bytes:
    """A valid image file in any mode a museum might serve, in a format that can hold it."""
    image = draw(images(modes=IMAGE_MODES))
    formats = {
        "RGB": ["JPEG", "PNG", "WEBP", "TIFF", "BMP", "GIF"],
        "L": ["JPEG", "PNG", "TIFF", "GIF"],
        "RGBA": ["PNG", "WEBP", "TIFF"],
        "P": ["PNG", "GIF", "TIFF"],
        "1": ["PNG", "TIFF", "BMP"],
        "CMYK": ["JPEG", "TIFF"],
        "LA": ["PNG", "TIFF"],
        "I;16": ["PNG", "TIFF"],
        "F": ["TIFF"],
        "I": ["TIFF"],
    }
    return encode(image, draw(st.sampled_from(formats[image.mode])))


def _decodes(image_bytes: bytes) -> Image.Image | None:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            return open_rgb(image_bytes)
        except Exception:  # noqa: BLE001 — any refusal is a legitimate answer here
            return None


# --- Decoding and the quality gate ------------------------------------------------


@budget(0.5)
@given(image_bytes=encoded_images())
def test_valid_images_of_any_mode_open_as_rgb_and_get_a_verdict(image_bytes):
    image = open_rgb(image_bytes)
    assert image.mode == "RGB" and image.width >= 1 and image.height >= 1
    image.load()  # usable after the source file object is gone

    assert fetch._image_bytes(image_bytes, "image") == image_bytes
    for landscape in (False, True):
        passed, reason = fetch._check_quality(image_bytes, landscape_orientation=landscape)
        # These are all far below 512 px, so none may pass, and each says why.
        assert passed is False and "resolution" in reason


@budget(0.5)
@given(
    image_bytes=st.one_of(
        mutated(encoded_images()),
        mutated(jpegs_with_exif()),
        jpegs_with_exif(damaged_exif()),
        st.binary(max_size=200),
    )
)
def test_damaged_files_are_refused_cleanly_or_fully_usable(image_bytes):
    """No file may be half accepted: decodable, and then fatal to a later step."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        passed, reason = fetch._check_quality(image_bytes)
        assert isinstance(passed, bool) and (reason == "") == passed

        try:
            accepted = fetch._image_bytes(image_bytes, "image")
        except fetch.UnusableRecord:
            assert _decodes(image_bytes) is None
            return
        assert accepted == image_bytes

        # Accepted means everything main() does with the source after the
        # fetch has to work: it runs after style transfer, with nothing left
        # to fall back to.
        image = open_rgb(image_bytes)
        assert image.mode == "RGB"
        score_image(image)
        exif = main.extract_exif(image_bytes)
        assert set(exif) <= main.PUBLISHED_EXIF_TAGS
        assert all(isinstance(value, str) for value in exif.values())
        main.serialize_metadata({"exif": exif})


@given(image_bytes=jpegs_with_exif())
def test_extract_exif_publishes_only_allowlisted_text(image_bytes):
    exif = main.extract_exif(image_bytes)
    assert set(exif) <= main.PUBLISHED_EXIF_TAGS
    assert not {"GPSInfo", "BodySerialNumber", "LensSerialNumber", "Orientation", "MakerNote"} & set(exif)
    for value in exif.values():
        assert isinstance(value, str)
        value.encode("utf-8")
    # What is published has to survive the canonical JSON encoding.
    main.serialize_metadata({"exif": exif}).decode("ascii")


@budget(0.5)
@given(image=images(), orientation=st.integers(min_value=1, max_value=8))
def test_orientation_is_applied_to_the_pixels(image, orientation):
    exif = Image.Exif()
    exif[_ORIENTATION] = orientation
    upright = open_rgb(encode(image, "PNG", exif=exif.tobytes()))
    swapped = orientation >= 5
    assert upright.size == ((image.height, image.width) if swapped else image.size)
    if orientation == 1:
        assert upright.tobytes() == image.tobytes()


# --- Scores ---------------------------------------------------------------------

_extreme_sizes = st.one_of(
    st.tuples(st.integers(min_value=1, max_value=40), st.integers(min_value=1, max_value=40)),
    st.tuples(st.integers(min_value=1, max_value=3), st.integers(min_value=500, max_value=3000)),
    st.tuples(st.integers(min_value=500, max_value=3000), st.integers(min_value=1, max_value=3)),
    st.tuples(st.sampled_from([511, 512, 513, 1024]), st.sampled_from([511, 512, 513, 1024])),
)


@budget(0.3)
@given(image=images(modes=IMAGE_MODES), size=_extreme_sizes, min_ratio=st.sampled_from([0.5, 1.0]))
def test_scores_are_finite_in_range_and_consistent(image, size, min_ratio):
    image = image.resize(size)
    width, height = size

    result = score_image(image, min_aspect_ratio=min_ratio)
    assert (result["width"], result["height"]) == size
    assert math.isfinite(result["sharpness"]) and result["sharpness"] >= 0
    assert result["resolution_ok"] == (min(size) >= MIN_DIMENSION)
    assert result["aspect_ratio_ok"] == (min_ratio <= width / height <= MAX_ASPECT_RATIO)
    assert result["sharpness_ok"] == (sharpness_score(image) >= MIN_SHARPNESS)
    assert result["pass"] == (
        result["resolution_ok"] and result["aspect_ratio_ok"] and result["sharpness_ok"]
    )
    assert check_aspect_ratio(image) == (MIN_ASPECT_RATIO <= width / height <= MAX_ASPECT_RATIO)

    aesthetics = aesthetic_score(image, nima=False)
    assert aesthetics["method"] == "heuristic-v1"
    assert 0.0 <= aesthetics["score"] <= 10.0
    for name in ("sharpness", "colorfulness", "contrast"):
        assert math.isfinite(aesthetics[name]) and aesthetics[name] >= 0
    assert 0.0 <= contrast_score(image) <= 127.5
    main.serialize_metadata({"aesthetic": aesthetics, "quality": result})


@given(value=st.integers(min_value=0, max_value=255), size=_extreme_sizes, mode=st.sampled_from(["RGB", "L"]))
def test_a_flat_image_has_no_sharpness_colour_or_contrast(value, size, mode):
    image = Image.new(mode, size, value if mode == "L" else (value, value, value))
    assert colorfulness_score(image) == 0.0
    assert contrast_score(image) == 0.0
    assert score_image(image)["pass"] is False
    # Below five pixels on a side there is no interior left once the edge
    # filter's untouched border is discounted, and the score is of that border.
    if min(size) * min(512 / max(size), 1.0) >= 5:
        assert sharpness_score(image) == 0.0
        assert aesthetic_score(image, nima=False)["score"] == 0.0


# --- Post-processing ----------------------------------------------------------------

_histograms = st.one_of(
    st.lists(st.integers(min_value=0, max_value=10**7), min_size=256, max_size=256),
    st.lists(st.sampled_from([0, 0, 0, 1, 10**9]), min_size=256, max_size=256),
    st.just([0] * 256),
)


@given(source=_histograms, reference=_histograms)
def test_histogram_lut_is_a_monotone_map_onto_levels_the_reference_has(source, reference):
    lut = postprocess._build_histogram_lut(source, reference)
    assert len(lut) == 256
    assert all(type(level) is int and 0 <= level <= 255 for level in lut)
    assert lut == sorted(lut)
    if any(reference):
        # A source level that occurs lands on a level the reference uses.
        used = [level for level in range(256) if reference[level]]
        for level in range(256):
            if source[level]:
                assert reference[lut[level]] or lut[level] <= used[0]


@given(histogram=_histograms)
def test_matching_a_histogram_to_itself_changes_no_pixel(histogram):
    lut = postprocess._build_histogram_lut(histogram, histogram)
    assert all(lut[level] == level for level in range(256) if histogram[level])


@budget(0.3)
@given(
    stylized=images(modes=IMAGE_MODES),
    content=images(modes=IMAGE_MODES),
    strength=st.sampled_from([-1.0, 0.0, 0.5, 0.8, 1.0, 2.0]) | st.floats(min_value=0.0, max_value=1.0),
)
def test_post_processing_keeps_the_frame(stylized, content, strength):
    harmonized = postprocess.color_harmonize(stylized, content, strength=strength)
    if strength <= 0.0:
        assert harmonized is stylized
    else:
        assert harmonized.mode == "RGB" and harmonized.size == stylized.size

    rgb = stylized.convert("RGB")
    assert postprocess.color_harmonize(rgb, rgb, strength=1.0).tobytes() == rgb.tobytes()

    sharpened = postprocess.sharpen(rgb)
    assert sharpened.mode == "RGB" and sharpened.size == rgb.size

    out = postprocess.postprocess(rgb, content.convert("RGB"))
    assert out.mode == "RGB" and out.size == rgb.size


# --- Encoders ---------------------------------------------------------------------

_metadata_text = st.one_of(_ascii, awkward_text, st.text(max_size=300))


@budget(0.3)
@given(
    image=images(max_side=32),
    title=_metadata_text,
    artist=_metadata_text,
    photographer=_metadata_text,
    license_url=st.sampled_from(["", "https://creativecommons.org/publicdomain/zero/1.0/"]),
    progressive=st.booleans(),
)
def test_embedded_exif_is_exactly_the_three_published_tags(
    image, title, artist, photographer, license_url, progressive
):
    metadata = {
        "title": title,
        "artist": artist,
        "photographer": photographer,
        "license": "CC0 1.0",
        "license_url": license_url,
    }
    jpeg = main.embed_exif(image, metadata, progressive=progressive)

    with Image.open(BytesIO(jpeg)) as written:
        written.load()
        assert written.format == "JPEG" and written.size == image.size
        exif = written.getexif()
        assert set(exif) <= {_DESCRIPTION, _ARTIST, _ORIENTATION + 0x8186}  # 0x8298: Copyright
        assert not exif.get_ifd(IFD.GPSInfo) and not exif.get_ifd(IFD.Exif)
        if title.isascii() and title.isprintable() and title == title.strip():
            assert exif.get(_DESCRIPTION, "") == title

    # The original is re-read for the public metadata: it must parse there too.
    extracted = main.extract_exif(jpeg)
    assert set(extracted) <= {"ImageDescription", "Artist", "Copyright"}
    assert main.strip_exif(image)[:2] == b"\xff\xd8"
    with Image.open(BytesIO(main.strip_exif(image))) as stripped:
        assert not stripped.getexif()


@budget(0.2)
@given(image=images(max_side=32), title=_ascii, with_exif=st.booleans())
def test_variants_decode_to_the_same_frame_and_only_stripped_loses_exif(image, title, with_exif):
    exif_bytes = None
    if with_exif:
        with Image.open(BytesIO(main.embed_exif(image, {"title": title, "license": "CC0 1.0"}))) as source:
            exif_bytes = source.getexif().tobytes()

    variants = generate_variants(image, exif_bytes=exif_bytes)
    assert (
        {"progressive.jpg", "stripped.jpg"}
        <= set(variants)
        <= {"avif", "webp", "progressive.jpg", "stripped.jpg"}
    )
    expected_format = {"avif": "AVIF", "webp": "WEBP", "progressive.jpg": "JPEG", "stripped.jpg": "JPEG"}
    for suffix, data in variants.items():
        with Image.open(BytesIO(data)) as decoded:
            decoded.load()
            assert decoded.format == expected_format[suffix]
            assert decoded.size == image.size
            has_exif = bool(decoded.getexif())
            assert has_exif == (with_exif and suffix != "stripped.jpg"), suffix

    manifest = main.build_manifest(
        {"license": "CC0 1.0"}, image.width, image.height, 1, variants, "2026-06-09"
    )
    assert len(manifest["variants"]) == 1 + len(variants)
    ratio_w, ratio_h = (int(part) for part in manifest["aspect_ratio"].split(":"))
    assert ratio_w * image.height == ratio_h * image.width and math.gcd(ratio_w, ratio_h) == 1
