# RAG System

Transcript search. Deployment, preloading and rollout are in
[backends.md](backends.md#colbert-sidecar-architecture).

## How it works

- ColBERT ranks passages by meaning; an FTS5 index in the same bundle answers
  exact wording. There is no reranking stage.
- The index bundle holds the chunks and everything derived from transcripts.
  PostgreSQL holds none of it: it only filters by access, visibility, event date
  and place.
- Everything is scoped by catalog, backend key and ColBERT model. The web app
  searches the scope `RAG_BACKEND_KEY` names.
- PyLate/FastPLAID has no transactional update, so a live bundle is never changed
  in place (see [Incremental Sync](#incremental-sync)).
- Chunks are 180-260 tokens with 40 overlapping, and passages are cut at 384
  (`doc_maxlen`), from a tuning pass in April 2026.

The default model, `jinaai/jina-colbert-v2`, is licensed for **non-commercial use
only**; see the [license table](../README.md#third-party-models--licenses) for how
to change it.

## Engine caveats

- **Periodic full rebuilds are required.** FastPLAID does not recompute
  centroids on incremental `add`/`remove`, so retrieval quality drifts as a
  bundle accumulates edits. Keep staged incremental sync as the outer loop but
  schedule periodic `--rebuild` passes; nothing does that automatically.
- **Build and query run in separate runtimes.** Index build/mutation happens in
  a GPU container; query happens in a CPU container. FastPLAID segfaulted during
  index creation in a mixed CPU-only image; the clean GPU-build / CPU-query
  split is what works reliably.
- **The ColBERT model revision is not pinned.** `jina-colbert-v2` loads with
  `trust_remote_code=True` and no `revision` (`besedy/lib/rag_pylate.py`), so the
  remote-code and weight files come from the floating Hugging Face `main`
  branch the first time the model cache is filled. The locked image fixes the
  Python packages, not those files; the `besedy_colbert_model_cache` volume is
  what keeps them stable between restarts. Pinning a revision is a code change
  that has not been made.
- **FlashAttention-4 is not used; native attention only.** An FA4 spike
  (`beta7`) failed to run on the reference Blackwell / CUDA 12.8 / Torch 2.11 /
  Transformers 4.46 image: the kernel raised a `_trait` error on both the cu128
  image and a pip-resolved cu130 stack, the advertised `cu13` extra did not
  resolve from PyPI, and Transformers 4.46 still detects only the legacy FA2
  path (so ColBERT gets no FA4 hook regardless). Those versions describe that
  throwaway spike image, not the active serving stack. Revisit only as a
  separate experimental image, never by changing the active one.

## Incremental Sync

`rag-colbert-index` updates per recording: it fingerprints each transcript,
compares it with the bundle's `source_state.sqlite`, and replaces all chunks of a
recording that changed. `--help` lists the modes (`--hash`, `--force`,
`--rebuild`).

- Every run works on a copy of the active bundle, validates it, and only then moves
  both the `index` symlink and `active_<model_slug>.json`. A failed validation
  leaves search as it was.
- The replaced bundle stays as the rollback copy; older ones are removed.
- A change of model, `doc_maxlen`, `index_bsize` or engine changes the bundle
  fingerprint: `--hash` is then refused and the sync rebuilds everything.
- Even a one-recording sync copies the bundle and audits all its chunks, so its
  time grows with the index.
- A transcript directory whose name is not a full 64-character hash is skipped with
  a warning.
- Only the current chunk version is served. Rebuild an unsupported bundle with
  `--rebuild`; nothing upgrades it.

## Corrected Transcripts

Published corrections replace the machine transcript of the same recording in
every sync; the two never coexist. The pointer files and the publication job are
described in [data-model.md](data-model.md#index-sources).

The host worker reads `[paths].corrections_dir` from the host `besedy.toml`, which
must name the same tree the web container mounts.
