"""Lettering in capitals, as read on the page -> a sentence a voice can say."""

import itertools
import re
import unicodedata
from functools import cache

from wordfreq import zipf_frequency

# A hyphen at the end of a line is part of the word after these: "est-/ce", "dépêche-/toi".
_KEPT_HYPHEN = re.compile(
    r"\b(EST|ALLEZ|VAS|DIS|PEUX|DOIS|SUIS|AS|A|VEUX|FAIS|QU'EST|N'EST|LÂCHE|RAMÈNE|TOI|LUI|VOUS"
    r"|NOUS|SANG|HOMMES|LÀ|CI|DARE|T|\w+ONS|\w+EZ)$",
    re.I,
)
_ACCENTS = {
    "a": "aàâ",
    "e": "eéèê",
    "i": "iîï",
    "o": "oô",
    "u": "uùû",
    "c": "cç",
    "ũ": "û",
    "á": "â",
}
_AUXILIARY = set(
    "ai as a avons avez ont suis es est sommes êtes sont avais avait aurais aurait été j'ai t'a"
    " t'as l'as l'a l'ai m'a l'avais n'ai n'a n'as".split()
)
_BETWEEN = set("rien pas bien tout jamais plus trop déjà me te encore".split())


@cache
def _common(word):
    """How common a French word is: 0 unknown, 7 everywhere."""
    return zipf_frequency(word, "fr")


def _join_lines(text):
    def join(match):
        keep = _KEPT_HYPHEN.search(text[: match.end(1)])
        return f"{match[1]}-{match[2]}" if keep else match[1] + match[2]

    return re.sub(r"(\w)-\s*\n\s*(\w)", join, text)


def _sentence_case(text):
    return re.sub(r"(^|[.!?]\s+)([^\W\d_])", lambda m: m[1] + m[2].upper(), text.lower())


def clean(text):
    """Without what a voice can't say; None when nothing is left (dots, a lone "!")."""
    text = unicodedata.normalize("NFKC", text).replace("’", "'").replace("…", "...")
    text = re.sub(r"[\u0370-\u03ff]+", "", text)
    text = _join_lines(text.strip())
    text = re.sub(r"(?<=\w)\+(?=\w)", "", text)
    text = re.sub(r"(?<=\w)- (?=\w)", "-", text)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"\s*[\u2600-\u27bf\ufe0f]+", "", text)
    if re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", text):
        return None
    if not re.search(r"[^\W\d_]{2}|\b[AÀOÔY]\b", text):
        return None
    text = re.sub(r"\s+([!?,.])", r"\1", text)
    text = re.sub(r"!{2,}", "!", text)
    text = re.sub(r"\?+!+[?!]*|!+\?+[?!]*", "?!", text)
    return _sentence_case(text)


def _accented(word):
    options = [_ACCENTS.get(c, c) for c in word]
    if sum(len(o) > 1 for o in options) > 7:
        return [word]
    return ["".join(o) for o in itertools.product(*options)]


def _split_in_two(word):
    """ "pasêtre" -> "pas être", when both halves are everyday words."""
    cuts = [(min(_common(word[:i]), _common(word[i:])), i) for i in range(2, len(word) - 2)]
    best, at = max(cuts, default=(0, 0))
    return f"{word[:at]} {word[at:]}" if best > 4.5 else None


def _french_word(word, before):
    prefix, word = re.match(r"^((?:[cdjlmnst]|qu)')?(.*)$", word).groups(default="")
    if word in ("ca", "ga", "qa"):
        return prefix + "ça"
    if "-" in word:
        joined = word.replace("-", "")
        if _common(joined) >= 2 and _common(joined) > _common(word) + 0.3:
            word = joined
        elif _common(word) == 0 and (
            _common(joined) > 0 or all(_common(part) < 2.5 for part in word.split("-"))
        ):
            word = joined
    if word == "désole" and not before:
        word = "désolé"
    if len(word) > 5 and word.isalpha() and _common(word) == 0:
        halves = _split_in_two(word)
        if halves:
            return prefix + halves
    if word.isalpha() and (len(word) > 2 or "ũ" in word):
        best = max(_accented(word), key=_common)
        if (_common(word) < 1.5 and _common(best) >= 2) or _common(best) > _common(word) + 1.6:
            word = best
        # "tu l'as frappe" -> "frappé".
        after_auxiliary = before and (
            before[-1] in _AUXILIARY
            or (len(before) > 1 and before[-1] in _BETWEEN and before[-2] in _AUXILIARY)
        )
        if word.endswith("e") and after_auxiliary:
            participle = word[:-1] + "é"
            if _common(participle) > _common(word) - 1 and _common(word[:-1] + "er") > 2:
                word = participle
    return prefix + word


def fix_french(text):
    """What reading capitals loses: accents, "!" taken for letters, words cut or glued."""
    text = re.sub(r"(?<=[^\W\d_])\s*\b(?:ii+|[1I]{2,})$", "!", text)
    text = re.sub(r"\s+ii\s+", " ! ", text)
    text = re.sub(r"\b([Hh]a|[Ss]ha)1\b", r"\1,", text)
    text = re.sub(r"(?i)\bquo ?i?(?=\s*[?!])", "Quoi", text)
    text = re.sub(r"^He\b(?=\s*[!?,])", "Hé", text)
    text = re.sub(r"^0\.\.\.", "Oh...", text)
    before, out = [], []
    for token in re.findall(r"[A-Za-zÀ-ÿũ'\-]+|[^A-Za-zÀ-ÿũ'\-]+", text):
        if re.match(r"[A-Za-zÀ-ÿũ]", token):
            word = _french_word(token.lower(), before)
            before.append(word)
            token = word[0].upper() + word[1:] if token[0].isupper() else word
        elif re.search(r"[.!?]", token):
            before = []
        out.append(token)
    return re.sub(r"\s+([!?])", r"\1", "".join(out)).strip()


def spoken(raw, language):
    text = clean(raw)
    if text and language == "fr":
        text = fix_french(text)
    return text or None


def is_sentence(raw, language):
    """Whether text out of a bubble is a thought or a caption, not a sound effect. Told by
    everyday words: only French is checked, elsewhere these texts are left out."""
    if language != "fr":
        return False
    words = re.findall(r"[^\W\d_]{2,}", raw)
    known = [w for w in words if _common(w.lower()) > 3.5]
    # The text model answers in English when it can't read a picture.
    english = sum(zipf_frequency(w.lower(), "en") - _common(w.lower()) for w in words)
    return len(known) >= 2 and len(known) >= len(words) / 2 and english < 0
