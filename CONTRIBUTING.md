# Contributing to Besedy

Besedy is a personal, single-maintainer project, shared in case it is useful.
Contributions and bug reports are welcome, but review is best-effort. Please open an issue
to discuss anything substantial before investing in a large change. For security issues do
**not** open a public issue; see [SECURITY.md](SECURITY.md).

Set up the Python toolkit as described in the [README](README.md#setup) and the web app as
in [web/README.md](web/README.md). Run Python through `uv run` or `just`, never plain
`python`. The transcription backends need an NVIDIA GPU, but much of the pipeline can be
explored without them.

[AGENTS.md](AGENTS.md) holds the conventions. Read its "Important Constraints" and
"Database Migrations" sections first: the storage layout and the migration rules are easy
to break.

## Checks Before Opening a PR

Run the ones for what you touched:

```bash
just ruff          # Python lint
just ruff-format   # Python formatting
just ty            # Python type check
just test          # Python tests
just web-check     # web: TypeScript, ESLint, unit tests
```

Add tests for new behaviour.

## Pull Requests

- Keep changes focused; avoid unrelated refactors in the same PR.
- Write short, imperative commit subjects (at most 72 characters).
- Say what changed and which commands you ran to verify it.
