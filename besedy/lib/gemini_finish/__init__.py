"""Finish a Gemini transcript after the pipeline has saved it.

The pipeline sends a staged recording to Gemini and saves the transcript as it
came back. Finishing it is a separate, manual step with two jobs:

1. a look for gaps (:mod:`.scan`, :mod:`.splice`): report stretches the
   service left out, which people mark in the transcript check; send a
   recording the service cannot finish in pieces and join them;
2. autocorrection (:mod:`.review`, :mod:`.cut`): apply a reviewed list of
   word-for-word replacements and cut the text into segments the transcript
   check can start from.

The result is the finished ``transcript.json``. A transcript check is created
from it later, as a frozen snapshot; nothing here creates or changes a check.
See ``docs/gemini-finish.md``.
"""
