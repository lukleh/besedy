# RAG Eval Fixtures

Synthetic Czech examples of the records `tests/rag_colbert_eval.py` reads. Their
questions and hashes are not from a real corpus and match no real index; use them
to check the parser and the workflow, not to score a search index. The placeholder
hashes are SHA-256 digests of `besedy-public-fixture-NN`, numbered across the four
files.

Questions and hashes from a real corpus belong in the gitignored
`tests/fixtures/rag/local/` and must never be committed. Chunk-ID targets have to be
regenerated after the chunk layout changes.

How to run an evaluation and read it:
[docs/rag-oblique-eval.md](../../../docs/rag-oblique-eval.md).
