"""Hypothesis strategies shared by the property tests in test_fuzz_*.py.

Importable because conftest.py puts this directory on sys.path.
"""

import math
from io import BytesIO

from hypothesis import settings
from hypothesis import strategies as st
from PIL import Image


def budget(fraction: float) -> settings:
    """Settings for a property that is cheaper or dearer than the profile assumes.

    A fraction of the active profile's ``max_examples`` (never below 5), so
    that `just fuzz` scales every property and not only the default ones.
    """
    return settings(max_examples=max(5, math.ceil(settings().max_examples * fraction)))


# Any character a JSON string can decode to. That includes unpaired
# surrogates: json.loads('"\\ud83d"') is a valid one-character str that no
# UTF-8 stream can carry.
any_char = st.characters(exclude_categories=())

# Text with a bias toward what breaks things downstream of an API response.
awkward_text = st.one_of(
    st.sampled_from(
        [
            "",
            " ",
            "\t\n",
            "\x00",
            "\x1b[31m",
            "\ud83d",
            "\udc00x",
            "￾￿",
            "‮",
            "é",
            "😀",
            "<script>alert(1)</script>",
            "]]>",
            "&amp;",
            '"',
            "'",
            "\\",
            "%s",
            "{0}",
            "nude",
            "Portrait",
            "landscape",
            "null",
            "0",
            "-1",
            "NaN",
        ]
    ),
    st.text(max_size=40),
    st.text(any_char, max_size=20),
)

# Numbers as json.loads produces them, including the NaN and Infinity tokens
# it accepts and integers past 2**64.
json_numbers = st.one_of(
    st.integers(min_value=-3, max_value=10),
    st.integers(),
    st.sampled_from([2**63, 2**64 + 1, -(2**63) - 1, 10**400]),
    st.floats(),
)

json_scalars = st.one_of(st.none(), st.booleans(), json_numbers, awkward_text)

# Any value json.loads can return.
json_values = st.recursive(
    json_scalars,
    lambda children: st.one_of(
        st.lists(children, max_size=4),
        st.dictionaries(awkward_text, children, max_size=4),
    ),
    max_leaves=8,
)


def mostly(common: st.SearchStrategy, rare: st.SearchStrategy, odds: int = 4) -> st.SearchStrategy:
    """``common`` ``odds`` times in ``odds + 1``, otherwise ``rare``.

    Repeating a branch inside ``st.one_of`` does not do this: one_of drops
    duplicate strategies, so every distinct branch stays equally likely.
    """
    return st.integers(min_value=0, max_value=odds).flatmap(lambda n: common if n < odds else rare)


def or_junk(strategy: st.SearchStrategy, odds: int = 4) -> st.SearchStrategy:
    """``strategy`` most of the time, any JSON value the rest."""
    return mostly(strategy, json_values, odds)


_MISSING = object()


@st.composite
def damaged(draw: st.DrawFn, fields: dict[str, st.SearchStrategy], max_damage: int = 2) -> dict:
    """A JSON object that is mostly what the API documents.

    Every field is drawn from its own strategy, then up to ``max_damage`` of
    them are removed or replaced with an arbitrary JSON value, and more often
    than not none are. All-random records never get past the first check;
    these reach the code behind it.
    """
    obj = {name: draw(strategy) for name, strategy in fields.items()}
    for _ in range(draw(mostly(st.just(0), st.integers(min_value=1, max_value=max_damage), odds=2))):
        name = draw(st.sampled_from(sorted(fields)))
        value = draw(st.one_of(st.just(_MISSING), json_values))
        if value is _MISSING:
            obj.pop(name, None)
        else:
            obj[name] = value
    return obj


IMAGE_MODES = ("RGB", "L", "RGBA", "P", "1", "CMYK", "LA", "I;16", "F", "I")


@st.composite
def images(
    draw: st.DrawFn,
    modes: tuple[str, ...] = ("RGB",),
    max_side: int = 48,
) -> Image.Image:
    """A small image: flat, a gradient, or noise, at any aspect ratio."""
    mode = draw(st.sampled_from(modes))
    width = draw(st.integers(min_value=1, max_value=max_side))
    height = draw(st.integers(min_value=1, max_value=max_side))
    kind = draw(st.sampled_from(["flat", "gradient", "noise"]))
    if kind == "flat":
        gray = Image.new("L", (width, height), draw(st.integers(min_value=0, max_value=255)))
        rgb = Image.merge("RGB", [gray, gray.point(lambda v: 255 - v), gray])
    elif kind == "gradient":
        rgb = Image.merge(
            "RGB",
            [
                Image.linear_gradient("L").resize((width, height)),
                Image.radial_gradient("L").resize((width, height)),
                Image.linear_gradient("L").rotate(90).resize((width, height)),
            ],
        )
    else:
        raw = draw(st.binary(min_size=width * height * 3, max_size=width * height * 3))
        rgb = Image.frombytes("RGB", (width, height), raw)
    return rgb if mode == "RGB" else rgb.convert(mode)


def encode(image: Image.Image, fmt: str = "JPEG", **options) -> bytes:
    buf = BytesIO()
    image.save(buf, format=fmt, **options)
    return buf.getvalue()


@st.composite
def mutated(draw: st.DrawFn, seeds: st.SearchStrategy[bytes], max_edits: int = 6) -> bytes:
    """Bytes from ``seeds`` with a few edits: overwritten, cut, repeated or inserted."""
    data = bytearray(draw(seeds))
    for _ in range(draw(st.integers(min_value=1, max_value=max_edits))):
        at = draw(st.integers(min_value=0, max_value=max(len(data) - 1, 0)))
        edit = draw(st.sampled_from(["set", "set", "truncate", "delete", "repeat", "insert"]))
        if edit == "set" and data:
            data[at] = draw(
                st.sampled_from([0x00, 0xFF, 0x7F, 0x80]) | st.integers(min_value=0, max_value=255)
            )
        elif edit == "truncate":
            del data[at:]
        elif edit == "delete":
            del data[at : at + draw(st.integers(min_value=1, max_value=32))]
        elif edit == "repeat":
            data[at:at] = data[at : at + draw(st.integers(min_value=1, max_value=32))]
        elif edit == "insert":
            data[at:at] = draw(st.binary(min_size=1, max_size=8))
    return bytes(data)
