"""Custom vocabulary file for the gemini-transcribe workflow."""

from __future__ import annotations

import hashlib
from pathlib import Path

# Limit of the Gemini API's `custom_vocabulary` list.
MAX_VOCABULARY_TERMS = 1000


class VocabularyFileError(ValueError):
    """The vocabulary file cannot be used."""


def load_vocabulary(path: Path) -> list[str]:
    """Return the terms of a vocabulary file: one per line, `#` starts a comment line."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as exc:
        raise VocabularyFileError(f"Cannot read vocabulary file {path}: {exc}") from exc

    terms: list[str] = []
    for line in lines:
        term = line.strip()
        if term and not term.startswith("#") and term not in terms:
            terms.append(term)
    if not terms:
        raise VocabularyFileError(f"Vocabulary file {path} lists no terms")
    if len(terms) > MAX_VOCABULARY_TERMS:
        raise VocabularyFileError(
            f"Vocabulary file {path} lists {len(terms)} terms; "
            f"the service accepts at most {MAX_VOCABULARY_TERMS}"
        )
    return terms


def vocabulary_fingerprint(terms: list[str]) -> str:
    """SHA-256 over the terms, so a transcript records which list it was made with."""
    return hashlib.sha256("\n".join(terms).encode("utf-8")).hexdigest()
