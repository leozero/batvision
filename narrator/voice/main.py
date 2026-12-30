"""Says lines with one voice, as MP3."""

import base64
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from child import answer  # first: it takes stdout

import lameenc
import numpy as np
import torch
from huggingface_hub import snapshot_download
from qwen_tts import Qwen3TTSModel

# Apache 2.0.
MODEL = ("Qwen/Qwen3-TTS-12Hz-1.7B-Base", "fd4b254389122332181a7c3db7f27e918eec64e3")
# The narrator: a voice made up by Qwen3-TTS VoiceDesign from a description, nobody's.
SAMPLE = str(Path(__file__).parent / "fr.wav")
SAMPLE_TEXT = (
    "Le vent s'était levé sur la plaine. Personne ne parlait, mais chacun savait que la bataille"
    " allait commencer."
)
LANGUAGES = {
    "de": "German",
    "en": "English",
    "es": "Spanish",
    "fr": "French",
    "it": "Italian",
    "pt": "Portuguese",
}
TOGETHER = 16
# A breath after each line, so that the volume's file can be listened to as it is.
PAUSE_S = 0.35

model = Qwen3TTSModel.from_pretrained(
    # By its folder: the library would load part of it at its latest version otherwise.
    snapshot_download(MODEL[0], revision=MODEL[1]),
    device_map="cuda:0",
    dtype=torch.bfloat16,
    attn_implementation="sdpa",
)
narrator = model.create_voice_clone_prompt(ref_audio=SAMPLE, ref_text=SAMPLE_TEXT)


def mp3(sound, rate):
    """Without silence around, and without the header that tells a file's length: these
    are put end to end, and any one can be cut out."""
    loud = np.flatnonzero(np.abs(sound) > 0.01)
    if len(loud):
        sound = sound[max(0, loud[0] - rate // 20) : loud[-1] + rate // 8]
    sound = np.concatenate([sound, np.zeros(int(rate * PAUSE_S), sound.dtype)])
    encoder = lameenc.Encoder()
    encoder.set_bit_rate(64)
    encoder.set_in_sample_rate(rate)
    encoder.set_channels(1)
    encoder.set_quality(2)
    encoder.silence()
    pcm = (np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes()
    return bytes(encoder.encode(pcm) + encoder.flush())


def say(request):
    language = LANGUAGES.get(request["language"], "Auto")
    lines = request["lines"]
    # Lines of a like length together: a batch lasts as long as its longest.
    order = sorted(range(len(lines)), key=lambda i: len(lines[i]))
    out = [""] * len(lines)
    for at in range(0, len(order), TOGETHER):
        batch = order[at : at + TOGETHER]
        longest = max(len(lines[i]) for i in batch)
        # The same line sounds the same when a page is made again.
        torch.manual_seed(7)
        sounds, rate = model.generate_voice_clone(
            text=[lines[i] for i in batch],
            language=[language] * len(batch),
            voice_clone_prompt=narrator,
            max_new_tokens=60 + 3 * longest,
        )
        for i, sound in zip(batch, sounds, strict=True):
            out[i] = base64.b64encode(mp3(sound, rate)).decode()
    return out


answer(say)
