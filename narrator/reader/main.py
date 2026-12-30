"""Finds the panels and the bubbles of pages, and reads them."""

import base64
import io
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from child import answer  # first: it takes stdout

import numpy as np
import onnxruntime
import torch
from huggingface_hub import hf_hub_download
from PIL import Image
from transformers import (
    AutoImageProcessor,
    AutoModelForImageTextToText,
    AutoModelForObjectDetection,
    AutoProcessor,
)

from layout import area, bubble_order, overlap, panel_of, panel_order, without_repeats
from text import is_sentence, spoken

# Pinned: a model replaced on the Hub doesn't reach the server. All under Apache 2.0.
PANELS = ("forkger/manga-panel-rfdetr", "4affe8220ac7869e8b0ae9469364147ab9e7d7a5")
BUBBLES = ("ogkalu/comic-text-and-bubble-detector", "16e8a622f91fabc6b5b65c96d32d1183f8843546")
LETTERS = ("PaddlePaddle/PaddleOCR-VL-1.5", "c58f4eb0888f3eef2be7a5e9b093476b27f4af51")

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
# Larger pages say nothing more to the detectors, and lettering stays readable.
LARGEST_SIDE = 3000
TOGETHER = 16

panel_net = onnxruntime.InferenceSession(
    hf_hub_download(PANELS[0], "manga-panel-rfdetr-med-576.onnx", revision=PANELS[1]),
    # On the processor: a third of a second, once a page.
    providers=["CPUExecutionProvider"],
)
bubble_eyes = AutoImageProcessor.from_pretrained(BUBBLES[0], revision=BUBBLES[1])
bubble_net = (
    AutoModelForObjectDetection.from_pretrained(BUBBLES[0], revision=BUBBLES[1]).cuda().eval()
)
letter_eyes = AutoProcessor.from_pretrained(LETTERS[0], revision=LETTERS[1])
letter_eyes.tokenizer.padding_side = "left"
letter_net = (
    AutoModelForImageTextToText.from_pretrained(
        LETTERS[0], revision=LETTERS[1], dtype=torch.bfloat16
    )
    .cuda()
    .eval()
)


def find_panels(page):
    small = np.asarray(page.resize((576, 576), Image.BILINEAR), np.float32) / 255
    batch = ((small - MEAN) / STD).transpose(2, 0, 1)[None]
    boxes, logits = panel_net.run(None, {"input": batch})
    scores = 1 / (1 + np.exp(-logits[0][:, 1]))
    width, height = page.size
    found = []
    for (x, y, w, h), score in zip(boxes[0].tolist(), scores.tolist(), strict=True):
        if score > 0.4:
            box = [(x - w / 2) * width, (y - h / 2) * height]
            box += [(x + w / 2) * width, (y + h / 2) * height]
            sides = (width, height, width, height)
            found.append([min(max(v, 0), side) for v, side in zip(box, sides, strict=True)])
    return without_repeats(found)


@torch.inference_mode()
def find_texts(page):
    """Texts in bubbles, with their bubble, then texts drawn on the picture."""
    seen = bubble_net(**bubble_eyes(images=page, return_tensors="pt").to("cuda"))
    result = bubble_eyes.post_process_object_detection(
        seen, target_sizes=[page.size[::-1]], threshold=0.4
    )[0]
    found = {"bubble": [], "text_bubble": [], "text_free": []}
    ranked = sorted(
        zip(
            result["scores"].tolist(),
            result["labels"].tolist(),
            result["boxes"].tolist(),
            strict=True,
        ),
        reverse=True,
    )
    for _, label, box in ranked:
        found[bubble_net.config.id2label[label]].append([round(v) for v in box])
    texts = []
    for box in found["text_bubble"]:
        if any(overlap(box, t["box"]) > 0.6 * min(area(box), area(t["box"])) for t in texts):
            continue
        around = [b for b in found["bubble"] if overlap(box, b) > 0.7 * area(box)]
        texts.append({"box": box, "around": min(around, key=area, default=box), "free": False})
    free = without_repeats(found["text_free"])
    return texts + [{"box": box, "around": box, "free": True} for box in free]


def crop_text(page, box):
    left, top, right, bottom = box
    crop = page.crop(
        (
            max(0, left - 12),
            max(0, top - 12),
            min(page.width, right + 12),
            min(page.height, bottom + 12),
        )
    )
    if min(crop.size) < 112:
        scale = 112 / min(crop.size)
        crop = crop.resize((round(crop.width * scale), round(crop.height * scale)), Image.LANCZOS)
    return crop


@torch.inference_mode()
def read_letters(crops):
    # Texts of a like size together: a batch lasts as long as its longest.
    order = sorted(range(len(crops)), key=lambda i: crops[i].width * crops[i].height)
    out = [""] * len(crops)
    for at in range(0, len(order), TOGETHER):
        chosen = order[at : at + TOGETHER]
        asks = [
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "image", "image": crops[i]},
                        {"type": "text", "text": "OCR:"},
                    ],
                }
            ]
            for i in chosen
        ]
        batch = letter_eyes.apply_chat_template(
            asks,
            add_generation_prompt=True,
            tokenize=True,
            return_dict=True,
            return_tensors="pt",
            processor_kwargs={"padding": True},
        ).to("cuda")
        # Its configuration leaves the cache off: every word would look at the picture again.
        said = letter_net.generate(**batch, max_new_tokens=200, do_sample=False, use_cache=True)
        words = letter_eyes.batch_decode(
            said[:, batch["input_ids"].shape[1] :], skip_special_tokens=True
        )
        for i, text in zip(chosen, words, strict=True):
            out[i] = text
    return out


def open_page(data):
    """None when it isn't a picture: the other pages are still read."""
    try:
        page = Image.open(io.BytesIO(base64.b64decode(data))).convert("RGB")
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        print("unreadable page:", error)
        return None
    if max(page.size) > LARGEST_SIDE:
        page.thumbnail((LARGEST_SIDE, LARGEST_SIDE), Image.LANCZOS)
    return page


def read(request):
    rtl, language = request["right_to_left"], request["language"]
    pages = [open_page(data) for data in request["pages"]]
    seen = [find_texts(page) if page else [] for page in pages]
    raws = iter(
        read_letters(
            [
                crop_text(page, t["box"])
                for page, texts in zip(pages, seen, strict=True)
                for t in texts
            ]
        )
    )
    out = []
    for page, texts in zip(pages, seen, strict=True):
        raw_texts = [(t, next(raws)) for t in texts]
        out.append(lay_out(page, raw_texts, rtl, language) if page else {"panels": [], "lines": []})
    return out


def lay_out(page, raw_texts, rtl, language):
    texts = []
    for text, raw in raw_texts:
        if text["free"] and not is_sentence(raw, language):
            continue
        said = spoken(raw, language)
        if said:
            texts.append({**text, "text": said})
    panels = panel_order(find_panels(page), rtl)
    groups = [[] for _ in panels] or [[]]
    for text in texts:
        groups[panel_of(text["box"], panels) if panels else 0].append(text)
    lines = []
    for number, group in enumerate(groups):
        # Two texts never share a box: the repeats are gone.
        by_box = {tuple(t["box"]): t for t in group}
        for box in bubble_order([t["box"] for t in group], rtl):
            text = by_box[tuple(box)]
            lines.append(
                {
                    "panel": number if panels else None,
                    "box": fraction(text["around"], page.size),
                    "text": text["text"],
                }
            )
    return {"panels": [fraction(p, page.size) for p in panels], "lines": lines}


def fraction(box, size):
    """[left, top, width, height], each from 0 to 1."""
    (left, top, right, bottom), (width, height) = box, size
    return [
        round(left / width, 4),
        round(top / height, 4),
        round((right - left) / width, 4),
        round((bottom - top) / height, 4),
    ]


answer(read)
