"""Tests for postprocess.py — color harmonization, sharpening, and pipeline."""

import numpy as np
from PIL import Image

from postprocess import (
    _build_histogram_lut,
    color_harmonize,
    postprocess,
    sharpen,
    upscale,
)

# --- helpers ---

def _solid_image(color: tuple[int, int, int], size: tuple[int, int] = (64, 64)) -> Image.Image:
    """Create a solid-color RGB image."""
    return Image.new("RGB", size, color)


def _gradient_image(size: tuple[int, int] = (256, 64)) -> Image.Image:
    """Create an image with a horizontal red gradient for histogram testing."""
    img = Image.new("RGB", size)
    pixels = img.load()
    assert pixels is not None
    w, h = size
    for x in range(w):
        for y in range(h):
            pixels[x, y] = (x % 256, 128, 128)
    return img


def _pixel_values(image: Image.Image) -> list[tuple[int, ...]]:
    """Collect pixel values without relying on deprecated getdata()."""
    values = []
    for y in range(image.height):
        for x in range(image.width):
            value = image.getpixel((x, y))
            assert isinstance(value, tuple)
            values.append(value)
    return values


# --- _build_histogram_lut ---

class TestBuildHistogramLut:
    def test_identity_histograms(self):
        """Identical histograms should produce near-identity LUT."""
        hist = [0] * 256
        hist[100] = 100
        hist[200] = 100
        lut = _build_histogram_lut(hist, hist)
        assert lut[100] == 100
        assert lut[200] == 200

    def test_lut_length(self):
        hist = [1] * 256
        lut = _build_histogram_lut(hist, hist)
        assert len(lut) == 256

    def test_lut_values_in_range(self):
        src = [0] * 256
        ref = [0] * 256
        src[50] = 500
        ref[200] = 500
        lut = _build_histogram_lut(src, ref)
        assert all(0 <= v <= 255 for v in lut)


# --- color_harmonize ---

class TestColorHarmonize:
    def test_returns_image(self):
        stylized = _solid_image((200, 100, 50))
        content = _solid_image((100, 150, 200))
        result = color_harmonize(stylized, content)
        assert isinstance(result, Image.Image)

    def test_preserves_size(self):
        stylized = _solid_image((200, 100, 50), size=(100, 80))
        content = _solid_image((100, 150, 200), size=(200, 160))
        result = color_harmonize(stylized, content)
        assert result.size == (100, 80)

    def test_zero_strength_returns_original(self):
        stylized = _solid_image((200, 100, 50))
        content = _solid_image((100, 150, 200))
        result = color_harmonize(stylized, content, strength=0.0)
        assert _pixel_values(result) == _pixel_values(stylized)

    def test_different_sizes(self):
        stylized = _solid_image((200, 100, 50), size=(64, 64))
        content = _solid_image((100, 150, 200), size=(128, 128))
        result = color_harmonize(stylized, content)
        assert result.size == (64, 64)

    def test_mode_is_rgb(self):
        stylized = _solid_image((200, 100, 50))
        content = _solid_image((100, 150, 200))
        result = color_harmonize(stylized, content)
        assert result.mode == "RGB"


# --- sharpen ---

class TestColorHarmonizeMatchesPerChannelReference:
    """color_harmonize applies the three channel tables in one pass. The result
    has to be the image the split / match / merge version produced."""

    @staticmethod
    def _reference(stylized: Image.Image, content: Image.Image, strength: float) -> Image.Image:
        stylized_rgb = stylized.convert("RGB")
        content_rgb = content.convert("RGB")
        if content_rgb.size != stylized_rgb.size:
            content_rgb = content_rgb.resize(stylized_rgb.size, Image.Resampling.LANCZOS)
        matched = Image.merge("RGB", [
            s_ch.point(_build_histogram_lut(s_ch.histogram(), c_ch.histogram()))
            for s_ch, c_ch in zip(stylized_rgb.split(), content_rgb.split(), strict=True)
        ])
        return matched if strength >= 1.0 else Image.blend(stylized_rgb, matched, strength)

    @staticmethod
    def _photo(seed: int, size: tuple[int, int]) -> Image.Image:
        rng = np.random.default_rng(seed)
        w, h = size
        # Skewed per channel, so the three tables differ from one another.
        data = np.stack([
            rng.integers(0, 256, (h, w)) // (channel + 1) + channel * 40
            for channel in range(3)
        ], axis=-1).clip(0, 255).astype(np.uint8)
        return Image.fromarray(data, "RGB")

    def test_same_pixels_at_partial_strength(self):
        stylized = self._photo(1, (120, 90))
        content = self._photo(2, (120, 90))

        result = color_harmonize(stylized, content, strength=0.8)

        assert result.tobytes() == self._reference(stylized, content, 0.8).tobytes()

    def test_same_pixels_at_full_strength_and_another_content_size(self):
        stylized = self._photo(3, (120, 90))
        content = self._photo(4, (300, 200))

        result = color_harmonize(stylized, content, strength=1.0)

        assert result.tobytes() == self._reference(stylized, content, 1.0).tobytes()

    def test_non_rgb_inputs_are_converted(self):
        stylized = self._photo(5, (64, 48)).convert("RGBA")
        content = self._photo(6, (64, 48)).convert("L")

        result = color_harmonize(stylized, content, strength=0.5)

        assert result.mode == "RGB"
        assert result.tobytes() == self._reference(stylized, content, 0.5).tobytes()

    def test_inputs_are_left_untouched(self):
        stylized = self._photo(7, (64, 48))
        content = self._photo(8, (64, 48))
        before = (stylized.tobytes(), content.tobytes())

        color_harmonize(stylized, content, strength=0.8)

        assert (stylized.tobytes(), content.tobytes()) == before


class TestSharpen:
    def test_returns_image(self):
        img = _gradient_image()
        result = sharpen(img)
        assert isinstance(result, Image.Image)

    def test_preserves_size(self):
        img = _gradient_image((128, 96))
        result = sharpen(img)
        assert result.size == (128, 96)

    def test_preserves_mode(self):
        img = _gradient_image()
        result = sharpen(img)
        assert result.mode == img.mode

    def test_custom_parameters(self):
        img = _gradient_image()
        result = sharpen(img, radius=1.0, percent=100, threshold=1)
        assert isinstance(result, Image.Image)


# --- upscale ---

class TestUpscale:
    def test_doubles_size(self):
        img = _solid_image((100, 100, 100), size=(32, 32))
        result = upscale(img, scale=2)
        assert result.size == (64, 64)

    def test_triple_scale(self):
        img = _solid_image((100, 100, 100), size=(20, 30))
        result = upscale(img, scale=3)
        assert result.size == (60, 90)

    def test_returns_image(self):
        img = _solid_image((100, 100, 100), size=(16, 16))
        result = upscale(img, scale=2)
        assert isinstance(result, Image.Image)


# --- postprocess pipeline ---

class TestPostprocess:
    def test_all_disabled_returns_original(self):
        stylized = _gradient_image()
        content = _gradient_image()
        result = postprocess(
            stylized, content,
            harmonize=False, do_sharpen=False, do_upscale=False,
        )
        assert _pixel_values(result) == _pixel_values(stylized)

    def test_only_harmonize(self):
        stylized = _solid_image((200, 100, 50))
        content = _solid_image((100, 150, 200))
        result = postprocess(
            stylized, content,
            harmonize=True, do_sharpen=False, do_upscale=False,
        )
        assert result.size == stylized.size

    def test_only_sharpen(self):
        stylized = _gradient_image()
        content = _gradient_image()
        result = postprocess(
            stylized, content,
            harmonize=False, do_sharpen=True, do_upscale=False,
        )
        assert result.size == stylized.size

    def test_only_upscale(self):
        stylized = _solid_image((128, 128, 128), size=(32, 32))
        content = _solid_image((128, 128, 128), size=(32, 32))
        result = postprocess(
            stylized, content,
            harmonize=False, do_sharpen=False, do_upscale=True, upscale_factor=2,
        )
        assert result.size == (64, 64)

    def test_all_enabled(self):
        stylized = _gradient_image((64, 48))
        content = _gradient_image((64, 48))
        result = postprocess(
            stylized, content,
            harmonize=True, do_sharpen=True, do_upscale=True, upscale_factor=2,
        )
        assert result.size == (128, 96)

    def test_returns_image(self):
        stylized = _gradient_image()
        content = _gradient_image()
        result = postprocess(stylized, content)
        assert isinstance(result, Image.Image)
