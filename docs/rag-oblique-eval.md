# Oblique RAG Evaluation

Oblique queries ask for evidence that the transcript does not name in the same
words. `tests/rag_colbert_eval.py` measures whether search finds the right moment
for them. Example records are in
[tests/fixtures/rag/](../tests/fixtures/rag/README.md).

- Give each target a chunk ID, or an audio hash with `start_seconds` and
  `end_seconds`. A target with only a hash is accepted, but finding the right
  recording does not mean finding the right moment.
- **Never commit questions, hashes or times from the real corpus.** Keep them in
  the gitignored `tests/fixtures/rag/local/`.

```bash
uv run python tests/rag_colbert_eval.py \
  --questions tests/fixtures/rag/local/oblique_queries.json \
  --index-dir /path/to/private/colbert/index \
  --cutoffs 10 50 100 200 \
  --details-path tmp/rag_eval/oblique_colbert.json \
  --include-hit-details
```

Reading the result: if strict recall (the target window) is low but audio recall
(the right recording) is high, look at chunking and context windows first. If both
are low, try query expansion in the MCP client before changing the model. Answer
synthesis must be evaluated separately.

All requested cutoffs are measured from one query at the largest cutoff. This is
prefix-neutral on the default fast PLAID backend. The Stanford PLAID backend
changes its probe width with `k`, so a lower cutoff from a multi-cutoff run may
not be directly comparable to a standalone `--k` run.
