import pytest
from text import clean, is_sentence, spoken


@pytest.mark.parametrize(
    ("raw", "said"),
    [
        ("LE\nMONSTRE\nDE GRAND\nLINE !!", "Le monstre de grand line!"),
        ("TU SOUS-\nESTIMES", "Tu sousestimes"),
        ("QU'EST-\nCE QUE TU\nFAIS LÀ ?", "Qu'est-ce que tu fais là?"),
        ("ÉCARTONS-\nNOUS !", "Écartons-nous!"),
        ("QUO I?!", "Quoi?!"),
        ("HE !", "Hé!"),
        ("DÉSOLE...", "Désolé..."),
        ("ÇA POUVAIT PASÊTRE PIRE !", "Ça pouvait pas être pire!"),
        ("NOUS AURIONS DŨ INTERVENIR", "Nous aurions dû intervenir"),
        ("AAA+H !!", "Aaah!"),
        ("QU'EN DIS- TU ?", "Qu'en dis-tu?"),
        ("SI TU LE DIS… OUI", "Si tu le dis... Oui"),
        ("Δ\nDEVENIR\nPIRATES\n?!", "Devenir pirates?!"),
    ],
)
def test_french_lettering_becomes_a_sentence(raw, said):
    assert spoken(raw, "fr") == said


@pytest.mark.parametrize("raw", ["……", "!", "!!?", "ドドド", "●●", ""])
def test_nothing_to_say(raw):
    assert spoken(raw, "fr") is None


def test_other_languages_keep_their_words():
    assert spoken("WHAT ARE YOU DOING\nHERE ?!", "en") == "What are you doing here?!"
    assert clean("ÜBER ALLES!") == "Über alles!"


def test_sound_effects_are_not_sentences():
    assert is_sentence("QU'EST-CE QUI A PU LES POUSSER", "fr")
    assert not is_sentence("STRETCH", "fr")
    assert not is_sentence("TIP\nTIP", "fr")
    assert not is_sentence("The image is too blurry to recognize any text content.", "fr")
