"""Processing modes for generated sheets: native detail, strict pixel art and manual review adjustments."""

from __future__ import annotations

from pathlib import Path

import pytest
from PIL import Image

from tests.test_animation import BODY, alpha_box, base_view, figure, recipe, sheet
from tests.test_operations import Pipeline, art_28, png

NATIVE = {"resample": "smooth", "alpha": {"mode": "preserve", "floor": 16, "ceiling": 240}}


@pytest.fixture
def pipe(tmp_path: Path) -> Pipeline:
    return Pipeline(tmp_path)


def painted_sheet(height: int, region: int = 80, glow: int = 128, matte: int = 252) -> bytes:
    """2×1 sheet of smooth-gradient figures (many colours) with a provider matte, a glow column and faint haze."""
    img = Image.new("RGBA", (2 * region, region), (0, 0, 0, 0))
    px = img.load()
    width = max(4, height // 3)
    for c in range(2):
        fx, ground = c * region + region // 2, region - 4
        for y in range(ground - height, ground):
            for x in range(fx - width // 2, fx + width // 2):
                t = (y - ground + height) / height
                px[x, y] = (round(60 + 150 * t), round(40 + 4 * (x - fx)) % 256, 120, matte)
        for y in range(ground - height, ground - height // 2):
            for x in range(fx + width // 2, fx + width // 2 + 3):
                px[x, y] = (255, 170, 40, glow)
        for x in range(c * region + 2, c * region + 8):
            px[x, 2] = (255, 255, 255, 5)
    return png(img)


def stats(im: Image.Image) -> tuple[int, int]:
    alpha = im.getchannel("A").histogram()
    colors = im.getcolors(maxcolors=im.width * im.height) or []
    return sum(alpha[1:255]), sum(1 for _, c in colors if c[3])


def test_native_detail_keeps_partial_alpha_and_gradients_that_pixel_mode_drops(pipe: Pipeline) -> None:
    folha = painted_sheet(48)
    pixel = pipe.run("animation_sheet", recipe(["a", "b"], 2, 1), [("candidate", folha), ("source", base_view())])
    native = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1), **NATIVE}, [("candidate", folha), ("source", base_view())])
    assert native["status"] == "ok", native.get("warnings")  # a smooth reduction is the expected path: no warning
    report = native["report"]
    assert report["resampling"] == {"method": "smooth", "measuredFactor": 0.5, "override": False}
    assert report["alpha"]["mode"] == "preserve"
    assert report["alpha"]["cleared"] == 12  # the 5-alpha haze is gone
    assert report["alpha"]["solidified"] > 0  # the 252 matte became opaque
    native_partial, native_colors = stats(Pipeline.image(native, "frame", "a"))
    pixel_partial, pixel_colors = stats(Pipeline.image(pixel, "frame", "a"))
    assert pixel_partial == 0 and pixel["report"]["alpha"] == {"mode": "binary", "partialIn": report["alpha"]["partialIn"], "partialOut": 0}
    assert native_partial > 0 and native_colors > pixel_colors
    assert report["fidelity"]["partialAlphaPixels"] == report["alpha"]["partialOut"] > 0
    # Opaque body pixels are opaque after the matte is lifted; the ground line is the base's.
    frame = Pipeline.image(native, "frame", "a")
    assert frame.getchannel("A").point(lambda a: 255 if a >= 128 else 0).getbbox()[3] == 30
    assert frame.getchannel("A").getextrema()[1] == 255


def test_native_detail_enlargement_is_flagged_and_manual_scale_and_offsets_apply(pipe: Pipeline) -> None:
    small = painted_sheet(12)
    up = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1), **NATIVE}, [("candidate", small), ("source", base_view())])
    assert up["status"] == "needs_review"
    assert any("Lanczos" in w["en"] and "no native detail" in w["en"] for w in up["warnings"])

    folha = sheet(2, 1, 40, [(16, 4, 24), (20, 4, 24)])
    plain = pipe.run("animation_sheet", recipe(["a", "b"], 2, 1), [("candidate", folha), ("source", base_view())])
    nudged = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1), "frameOffsets": {"b": [3, -2]}}, [("candidate", folha), ("source", base_view())])
    pa, pb = alpha_box(Pipeline.image(plain, "frame", "b")), alpha_box(Pipeline.image(nudged, "frame", "b"))
    assert (pb[0] - pa[0], pb[3] - pa[3]) == (3, -2)
    assert alpha_box(Pipeline.image(plain, "frame", "a")) == alpha_box(Pipeline.image(nudged, "frame", "a"))
    entries = {f["frameId"]: f for f in nudged["report"]["frames"]}
    assert entries["b"]["nudge"] == [3, -2] and "nudge" not in entries["a"]

    # An override equal to 1 keeps the pixels as drawn, even where the measured factor would resample.
    tall = sheet(2, 1, 60, [(20, 4, 48), (30, 4, 48)])
    kept = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1, cell=64), "scaleOverride": 1.0}, [("candidate", tall), ("source", base_view(64, (32, 60), 24))])
    assert kept["report"]["scale"]["resampled"] is False and kept["report"]["resampling"]["override"] is True
    assert kept["report"]["resampling"]["measuredFactor"] == 0.5
    box = alpha_box(Pipeline.image(kept, "frame", "a"))
    assert box[3] - box[1] == 48
    halved = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1, cell=64), "scaleOverride": 0.25}, [("candidate", tall), ("source", base_view(64, (32, 60), 24))])
    box = alpha_box(Pipeline.image(halved, "frame", "a"))
    assert box[3] - box[1] == 12 and halved["report"]["scale"]["factor"] == 0.25


def test_strict_palette_reduction_is_shared_by_all_frames(pipe: Pipeline) -> None:
    folha = painted_sheet(24, region=40)
    res = pipe.run("animation_sheet", {**recipe(["a", "b"], 2, 1), "paletteColors": 4}, [("candidate", folha), ("source", base_view())])
    palette = res["report"]["palette"]
    assert palette["requested"] == 4 and palette["after"] <= 4 < palette["before"]
    colors = set()
    for f in "ab":
        frame = Pipeline.image(res, "frame", f)
        assert stats(frame)[0] == 0  # alpha stays binary
        colors |= {c for _, c in frame.getcolors() if c[3]}
    assert len(colors) <= 4
    strip = Pipeline.image(res, "strip")
    assert strip.crop((32, 0, 64, 32)).tobytes() == Pipeline.image(res, "frame", "b").tobytes()


def test_unzoom_opaque_agreement_and_forced_grid(pipe: Pipeline) -> None:
    art = art_28().resize((28 * 4, 28 * 4), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", (28 * 4 * 2, 28 * 4 * 2), (0, 0, 0, 0))
    canvas.paste(art, (0, 0))
    opaque = pipe.run("unzoom", {"minAgreement": 0.9, "agreementOver": "opaque"}, [("source", png(canvas))])
    assert opaque["report"]["detected"] is True and opaque["report"]["agreementOver"] == "object"
    assert abs(opaque["report"]["cell"][0] - 4) < 0.01
    keyed = Image.new("RGBA", canvas.size, (200, 30, 140, 255))
    keyed.alpha_composite(canvas)
    both = pipe.run("unzoom", {"minAgreement": 0.9, "agreementOver": "opaque", "ignoreKeyHue": {"hueTolerance": 30, "minSaturation": 96}}, [("source", png(keyed))])
    assert both["report"]["agreementOver"] == "object"

    forced = pipe.run("unzoom", {"minAgreement": 0.9, "forceCell": 4}, [("source", png(art))])
    assert forced["status"] == "ok" and forced["report"]["forced"] is True and forced["report"]["grid"] == [28, 28]
    assert Pipeline.image(forced, "native").tobytes() == art_28().tobytes()
    off = pipe.run("unzoom", {"minAgreement": 0.9, "forceCell": 7, "agreementOver": "opaque"}, [("source", png(art))])
    assert off["status"] == "needs_review" and off["report"]["agreement"] < 0.9 and off["report"]["agreementOver"] == "object"
    tiny = Image.new("RGBA", (3, 3), BODY)
    err = pipe.run("unzoom", {"minAgreement": 0.9, "forceCell": 4}, [("source", png(tiny))])
    assert err["status"] == "error" and err["error"]["code"] == "geometry_mismatch"


def test_default_recipe_report_shape_is_backward_compatible(pipe: Pipeline) -> None:
    """Automatic mode sends the historical recipe; the historical report keys keep their exact shape."""
    folha = sheet(2, 1, 40, [(16, 4, 24), (20, 4, 24)])
    res = pipe.run("animation_sheet", recipe(["a", "b"], 2, 1), [("candidate", folha), ("source", base_view())])
    assert set(res["report"]["scale"]) == {"factor", "resampled", "medianHeight", "baseHeight", "scaleBy"}
    assert res["report"]["resampling"]["method"] == "pixel"
    assert "palette" not in res["report"]
    img = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    figure(img, 4, 7, 5, 4)
    assert img.getbbox() is not None
