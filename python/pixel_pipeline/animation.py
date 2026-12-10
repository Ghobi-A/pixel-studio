"""Animação (cartão S1, plan/05 §normalização de tira): folha → quadros na célula da base.

Uma rota genérica de imagem devolve uma folha com os quadros numa grade
declarada no plano (colunas × linhas, leitura da esquerda para a direita e de
cima para baixo). Aqui:

1. a folha é dividida em regiões proporcionais à grade (o modelo raramente acerta
   o pixel exato da divisão, mas respeita a ordem);
2. o conteúdo de cada região é medido com alfa binário;
3. UM fator de escala comum leva a altura mediana dos quadros à altura da base
   (nada de escala por quadro, que faria a figura pulsar);
4. cada quadro é assentado pelo apoio: em cada linha da folha o quadro mais
   baixo pisa na linha de chão da base, e o pé fica no x do pivô; a altura
   desenhada acima do chão (salto) é preservada e, em ações não cíclicas, também
   o deslocamento horizontal (recuo) — não se recentraliza pela caixa do conteúdo.

Entradas: `candidate` (folha já normalizada) e `source` (vista aprovada da base,
na célula lógica). Saídas: um PNG por quadro (`frame`, chave = ID do quadro) e
a tira horizontal (`strip`).

Modos de processamento (receita):

- `resample: "pixel"` (padrão) reduz por maioria de bloco e amplia por vizinho
  mais próximo, com alfa binário — pixel art de grade exata;
- `resample: "smooth"` + `alpha: {"mode": "preserve"}` (detalhe nativo) reamostra
  com Lanczos sobre alfa pré-multiplicado e mantém o alfa parcial (brilho,
  bordas suavizadas); só o "véu" abaixo de `floor` vira transparente e o matte
  acima de `ceiling` vira opaco;
- `scaleOverride` e `frameOffsets` são ajustes manuais da revisão;
- `paletteColors` reduz deliberadamente todos os quadros a uma paleta comum.
"""

from __future__ import annotations

from pathlib import Path
from statistics import median
from typing import Any

from PIL import Image

from pixel_pipeline.i18n import tx
from pixel_pipeline.operations import _block_mode, inputs_by_ordinal, load_rgba, recipe_of, respond, write_png
from pixel_pipeline.protocol import PipelineError, Text, input_by_role

Json = dict[str, Any]

FEET_BAND = 0.12


def _binary(image: Image.Image, threshold: int) -> Image.Image:
    alpha = image.getchannel("A").point(lambda a: 255 if a >= threshold else 0)
    out = Image.composite(image, Image.new("RGBA", image.size, (0, 0, 0, 0)), alpha)
    out.putalpha(alpha)
    return out


def _clean_alpha(image: Image.Image, floor: int, ceiling: int) -> tuple[Image.Image, int, int]:
    """Alfa parcial preservado: abaixo de `floor` vira 0 (véu/ruído), a partir de `ceiling` vira 255 (matte)."""
    alpha = image.getchannel("A")
    hist = alpha.histogram()
    cleared = sum(hist[1:floor])
    solidified = sum(hist[ceiling:255])
    alpha = alpha.point(lambda a: 0 if a < floor else 255 if a >= ceiling else a)
    out = Image.composite(image, Image.new("RGBA", image.size, (0, 0, 0, 0)), alpha.point(lambda a: 255 if a else 0))
    out.putalpha(alpha)
    return out, cleared, solidified


def _visible_colors(image: Image.Image) -> int:
    """Cores distintas entre os pixels visíveis (alfa > 0), RGBA."""
    colors = image.getcolors(maxcolors=image.width * image.height) or []
    return sum(1 for _, c in colors if c[3])


def _reduce_palette(image: Image.Image, colors: int) -> tuple[Image.Image, int]:
    """Paleta comum de `colors` cores tirada só dos pixels visíveis; alfa intocado, sem pontilhado."""
    alpha = image.getchannel("A")
    visible = [p[:3] for p in image.get_flattened_data() if p[3]]
    sample = Image.new("RGB", (max(1, len(visible)), 1))
    sample.putdata(visible or [(0, 0, 0)])
    palette = sample.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    mapped = image.convert("RGB").quantize(palette=palette, dither=Image.Dither.NONE).convert("RGBA")
    mapped = Image.composite(mapped, Image.new("RGBA", image.size, (0, 0, 0, 0)), alpha.point(lambda a: 255 if a else 0))
    mapped.putalpha(alpha)
    return mapped, len(palette.getcolors() or [])


def _feet_x(image: Image.Image, box: tuple[int, int, int, int]) -> float:
    """Centro horizontal dos pixels opacos na faixa inferior do conteúdo (o apoio)."""
    left, top, right, bottom = box
    band = max(1, round((bottom - top) * FEET_BAND))
    alpha = image.getchannel("A")
    xs: list[int] = []
    for y in range(bottom - band, bottom):
        for x in range(left, right):
            if alpha.getpixel((x, y)):
                xs.append(x)
    return sum(xs) / len(xs) if xs else (left + right) / 2


def _scale(image: Image.Image, factor: float, resample: str = "pixel") -> Image.Image:
    if factor == 1:
        return image
    size = (max(1, round(image.width * factor)), max(1, round(image.height * factor)))
    if resample == "smooth":
        # Pillow pré-multiplica o alfa de RGBA nos filtros: bordas sem halo escuro, brilho translúcido preservado.
        return image.resize(size, Image.Resampling.LANCZOS)
    if factor < 1:
        # Redução sem cores novas: maioria do bloco (contornos finos podem afinar; o relatório avisa).
        return _block_mode(image, size)
    return image.resize(size, Image.Resampling.NEAREST)


def grid_crossings(sheet: Image.Image, xs: list[int], ys: list[int], minimum: int = 3) -> list[dict[str, str]]:
    """Linhas internas da grade atravessadas por conteúdo opaco (o modelo não respeitou as células)."""
    alpha = sheet.getchannel("A").load()
    w, h = sheet.size
    found: list[dict[str, str]] = []
    for i, x in enumerate(xs[1:-1], start=1):
        hits = sum(1 for y in range(h) if alpha[x - 1, y] and alpha[x, y])
        if hits >= minimum:
            found.append(tx(f"coluna {i}|{i + 1} ({hits} px)", f"column {i}|{i + 1} ({hits} px)"))
    for j, y in enumerate(ys[1:-1], start=1):
        hits = sum(1 for x in range(w) if alpha[x, y - 1] and alpha[x, y])
        if hits >= minimum:
            found.append(tx(f"linha {j}|{j + 1} ({hits} px)", f"row {j}|{j + 1} ({hits} px)"))
    return found


def crossing_warning(crossings: list[dict[str, str]]) -> dict[str, str]:
    """Aviso de conteúdo atravessando as divisões internas da grade (folha de animação ou de estado)."""
    return tx(
        f"Conteúdo atravessa a divisão da grade ({', '.join(c['pt-BR'] for c in crossings)}): o modelo não respeitou as células; quadros podem sair cortados — revise",
        f"Content crosses the grid divisions ({', '.join(c['en'] for c in crossings)}): the model did not respect the cells; frames may come out clipped — review them",
    )


def _paste_clipped(canvas: Image.Image, content: Image.Image, dx: int, dy: int) -> None:
    """Compõe `content` em `(dx, dy)` descartando o que sair da tela (contado à parte no relatório)."""
    left, top = max(0, dx), max(0, dy)
    right, bottom = min(canvas.width, dx + content.width), min(canvas.height, dy + content.height)
    if right <= left or bottom <= top:
        return
    piece = content.crop((left - dx, top - dy, right - dx, bottom - dy))
    canvas.alpha_composite(piece, dest=(left, top))


def animation_sheet(request: Json, workdir: Path) -> Json:
    recipe = recipe_of(request)
    cols, rows = recipe["columns"], recipe["rows"]
    frame_ids: list[str] = recipe["frameIds"]
    cw, ch = recipe["cell"]
    threshold = recipe["alphaThreshold"]
    tolerance = recipe["scaleTolerance"]
    resample = recipe.get("resample", "pixel")
    alpha_cfg = recipe.get("alpha") or {"mode": "binary"}
    preserve = alpha_cfg["mode"] == "preserve"
    floor, ceiling = (alpha_cfg["floor"], alpha_cfg["ceiling"]) if preserve else (threshold, threshold)
    nudges: dict[str, list[int]] = recipe.get("frameOffsets") or {}
    _, sheet_path = input_by_role(request, workdir, "candidate")
    _, base_path = input_by_role(request, workdir, "source")
    received = load_rgba(sheet_path)
    alpha_report: Json = {"mode": alpha_cfg["mode"], "partialIn": sum(received.getchannel("A").histogram()[1:255])}
    if preserve:
        # A medida (caixa, pé, chão) usa alfa binário; os pixels publicados mantêm o alfa parcial.
        art, cleared, solidified = _clean_alpha(received, floor, ceiling)
        alpha_report.update(floor=floor, ceiling=ceiling, cleared=cleared, solidified=solidified)
        sheet = _binary(art, threshold)
    else:
        sheet = _binary(received, threshold)
        art = sheet
    base = _binary(load_rgba(base_path), threshold)
    if base.size != (cw, ch):
        raise PipelineError("geometry_mismatch", tx(f"A vista da base tem {base.width}×{base.height}; a célula declarada é {cw}×{ch}", f"Base view is {base.width}×{base.height}; the declared cell is {cw}×{ch}"))
    base_box = base.getchannel("A").getbbox()
    if base_box is None:
        raise PipelineError("unsupported_input", tx("A vista da base está vazia", "Base view is empty"))
    base_height = base_box[3] - base_box[1]
    base_bottom = base_box[3]
    base_feet = _feet_x(base, base_box)
    if len(frame_ids) > cols * rows:
        raise PipelineError("geometry_mismatch", tx(f"{len(frame_ids)} quadros para {cols * rows} células", f"{len(frame_ids)} frames for {cols * rows} cells"))

    sw, sh = sheet.size
    xs = [round(i * sw / cols) for i in range(cols + 1)]
    ys = [round(j * sh / rows) for j in range(rows + 1)]
    regions: list[Json] = []
    warnings: list[Text] = []
    crossings = grid_crossings(sheet, xs, ys)
    if crossings:
        warnings.append(crossing_warning(crossings))
    for index in range(cols * rows):
        r, c = divmod(index, cols)
        rect = (xs[c], ys[r], xs[c + 1], ys[r + 1])
        region = sheet.crop(rect)
        box = region.getchannel("A").getbbox()
        if index >= len(frame_ids):
            if box is not None:
                warnings.append(tx(f"Célula {index + 1} da folha tem conteúdo mas não corresponde a nenhum quadro pedido (sobra na grade)", f"Sheet cell {index + 1} has content but matches no requested frame (leftover in the grid)"))
            continue
        regions.append({"index": index, "rect": rect, "image": region, "art": art.crop(rect), "box": box})

    measured = [g for g in regions if g["box"] is not None]
    if not measured:
        raise PipelineError("unsupported_input", tx("Nenhum quadro com conteúdo na folha", "No frame with content in the sheet"))
    heights = [g["box"][3] - g["box"][1] for g in measured]
    median_height = median(heights)
    factor = base_height / median_height if median_height else 1.0
    # Objetos (S3): a tampa que abre muda a altura, não a largura do corpo; a escala comum vem da largura.
    scale_by = recipe.get("scaleBy", "height")
    if scale_by == "width":
        median_width = median(g["box"][2] - g["box"][0] for g in measured)
        factor = (base_box[2] - base_box[0]) / median_width if median_width else 1.0
    measured_factor = factor
    override = recipe.get("scaleOverride")
    if override is not None:
        factor = override
    resampled = abs(factor - 1) > (0 if override is not None else tolerance)
    if not resampled:
        factor = 1.0
    elif resample == "smooth":
        if factor > 1:
            # Detalhe nativo não inventa pixels: ampliar suaviza, então a revisão é pedida.
            warnings.append(tx(f"Folha desenhada menor que a base: ampliação comum de {factor:.3f}× por Lanczos; não há detalhe nativo a recuperar — revise", f"Sheet drawn smaller than the base: common {factor:.3f}× Lanczos enlargement; there is no native detail to recover — review it"))
    elif factor < 1:
        warnings.append(tx(f"Folha desenhada maior que a base: redução comum de {factor:.3f}× por maioria de bloco; revise contornos finos", f"Sheet drawn larger than the base: common {factor:.3f}× reduction by block majority; review thin outlines"))
    else:
        warnings.append(tx(f"Folha desenhada menor que a base: ampliação comum de {factor:.3f}× por vizinho mais próximo; revise a grade", f"Sheet drawn smaller than the base: common {factor:.3f}× nearest-neighbor enlargement; review the grid"))

    # Referências do quadro típico: folga entre o pé e o fundo da região e posição do pé no centro da região.
    for g in measured:
        left, top, right, bottom = g["box"]
        rw = g["rect"][2] - g["rect"][0]
        g["gap"] = (g["rect"][3] - g["rect"][1]) - bottom
        g["feetOffset"] = _feet_x(g["image"], g["box"]) - rw / 2
    # Chão por linha da folha: o quadro mais baixo de cada linha toca o chão (o modelo nem sempre
    # alinha as linhas entre si); os outros sobem o quanto foram desenhados acima dele (salto preservado).
    keep_x = recipe["keepHorizontalOffsets"]
    ground_gap: dict[int, float] = {}
    typical_feet: dict[int, float] = {}
    for row in {g["index"] // cols for g in measured}:
        same = [g for g in measured if g["index"] // cols == row]
        ground_gap[row] = min(g["gap"] for g in same)
        typical_feet[row] = median(g["feetOffset"] for g in same)

    frames: list[Json] = []
    canvases: list[Image.Image] = []
    strip = Image.new("RGBA", (cw * len(frame_ids), ch), (0, 0, 0, 0))
    for k, g in enumerate(regions):
        frame_id = frame_ids[k]
        canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        entry: Json = {"frameId": frame_id, "cell": k, "regionRect": [g["rect"][0], g["rect"][1], g["rect"][2] - g["rect"][0], g["rect"][3] - g["rect"][1]]}
        if g["box"] is None:
            warnings.append(tx(f"Quadro {frame_id} veio vazio na folha", f"Frame {frame_id} came out empty in the sheet"))
            entry.update(empty=True, contentBox=None, offset=None, clippedPixels=0, lift=0, shift=0)
        else:
            content = _scale(g["art"].crop(g["box"]), factor, resample)
            if preserve:
                content = _clean_alpha(content, floor, ceiling)[0]
                mask = _binary(content, threshold)
            else:
                content = _binary(content, threshold)
                mask = content
            local_box = mask.getchannel("A").getbbox() or (0, 0, content.width, content.height)
            feet = _feet_x(mask, local_box)
            # Deslocamento intencional relativo ao quadro típico (salto sobe, recuo anda), na escala comum.
            row = g["index"] // cols
            lift = round((g["gap"] - ground_gap[row]) * factor)
            shift = round((g["feetOffset"] - typical_feet[row]) * factor) if keep_x else 0
            nudge = nudges.get(frame_id, [0, 0])
            dx = round(base_feet + shift - feet) + nudge[0]
            dy = base_bottom - lift - local_box[3] + nudge[1]
            _paste_clipped(canvas, content, dx, dy)
            visible_in = sum(1 for a in canvas.getchannel("A").getdata() if a)
            visible_total = sum(1 for a in content.getchannel("A").getdata() if a)
            clipped = visible_total - visible_in
            if clipped:
                warnings.append(tx(f"Quadro {frame_id}: {clipped} pixel(s) ficaram fora da célula {cw}×{ch}; amplie a célula ou as margens", f"Frame {frame_id}: {clipped} pixel(s) fell outside the {cw}×{ch} cell; enlarge the cell or the margins"))
            entry.update(
                empty=False,
                contentBox=[g["box"][0], g["box"][1], g["box"][2] - g["box"][0], g["box"][3] - g["box"][1]],
                offset=[dx, dy],
                clippedPixels=clipped,
                lift=lift,
                shift=shift,
            )
            if nudge != [0, 0]:
                entry["nudge"] = list(nudge)
        strip.alpha_composite(canvas, dest=(k * cw, 0))
        canvases.append(canvas)
        frames.append(entry)
    palette_report: Json | None = None
    colors = recipe.get("paletteColors")
    if colors is not None:
        before = _visible_colors(strip)
        strip, used = _reduce_palette(strip, colors)
        palette_report = {"requested": colors, "before": before, "after": _visible_colors(strip), "paletteSize": used}
        canvases = [strip.crop((k * cw, 0, (k + 1) * cw, ch)) for k in range(len(canvases))]
    outputs = [write_png(workdir, canvas, f"out/frames/{k:03d}.png", "frame", key=frame_ids[k]) for k, canvas in enumerate(canvases)]
    outputs.append(write_png(workdir, strip, "out/strip.png", "strip"))
    strip_alpha = strip.getchannel("A").histogram()
    report = {
        "sheetSize": [sw, sh],
        "grid": [cols, rows],
        "cell": [cw, ch],
        "base": {"contentBox": [base_box[0], base_box[1], base_box[2] - base_box[0], base_box[3] - base_box[1]], "feetX": round(base_feet, 2), "ground": base_bottom},
        "scale": {"factor": round(factor, 4), "resampled": resampled, "medianHeight": median_height, "baseHeight": base_height, "scaleBy": scale_by},
        "resampling": {"method": resample, "measuredFactor": round(measured_factor, 4), "override": override is not None},
        "alpha": {**alpha_report, "partialOut": sum(strip_alpha[1:255])},
        # Medidas de fidelidade da tira publicada: cores visíveis e pixels com alfa parcial.
        "fidelity": {"visibleColors": _visible_colors(strip), "visiblePixels": sum(strip_alpha[1:]), "partialAlphaPixels": sum(strip_alpha[1:255])},
        "frames": frames,
    }
    if palette_report is not None:
        report["palette"] = palette_report
    return respond(outputs, report, warnings)


def animation_contact_sheet(request: Json, workdir: Path) -> Json:
    """Quadros lado a lado em zoom inteiro (vizinho mais próximo) sobre fundo chapado ou quadriculado."""
    recipe = recipe_of(request)
    cw, ch = recipe["cell"]
    zoom, cols, gap = recipe["zoom"], recipe["columns"], recipe["gap"]
    layers = inputs_by_ordinal(request, workdir, "layer")
    if not layers:
        raise PipelineError("invalid_request", tx("Folha de contato exige ao menos um quadro (papel layer)", "Contact sheet needs at least one frame (layer role)"))
    frames = [load_rgba(layers[i]) for i in sorted(layers)]
    for i, frame in enumerate(frames):
        if frame.size != (cw, ch):
            raise PipelineError("geometry_mismatch", tx(f"Quadro {i + 1} tem {frame.width}×{frame.height}; a célula é {cw}×{ch}", f"Frame {i + 1} is {frame.width}×{frame.height}; the cell is {cw}×{ch}"))
    n = len(frames)
    used_cols = min(cols, n)
    rows = (n + cols - 1) // cols
    tile_w, tile_h = cw * zoom, ch * zoom
    width = used_cols * tile_w + (used_cols + 1) * gap
    height = rows * tile_h + (rows + 1) * gap
    background = recipe["background"]
    if background:
        rgb = tuple(int(background[i : i + 2], 16) for i in (1, 3, 5))
        sheet = Image.new("RGBA", (width, height), (*rgb, 255))
    else:
        sheet = Image.new("RGBA", (width, height), (255, 255, 255, 255))
        square = max(4, zoom * 2)
        light, dark = (236, 236, 232, 255), (204, 204, 198, 255)
        for y in range(0, height, square):
            for x in range(0, width, square):
                if (x // square + y // square) % 2:
                    sheet.paste(dark, (x, y, min(width, x + square), min(height, y + square)))
                else:
                    sheet.paste(light, (x, y, min(width, x + square), min(height, y + square)))
    for i, frame in enumerate(frames):
        r, c = divmod(i, cols)
        big = frame.resize((tile_w, tile_h), Image.Resampling.NEAREST)
        sheet.alpha_composite(big, dest=(gap + c * (tile_w + gap), gap + r * (tile_h + gap)))
    report = {"frames": n, "zoom": zoom, "grid": [used_cols, rows], "size": [width, height]}
    return respond([write_png(workdir, sheet, "out/contact.png", "contact")], report)
