# Tests

```bash
just test                                       # full Python suite
uv run pytest -m "not slow and not integration and not e2e"   # fast part
just test-jobs -q                               # jobs API, ingest, correction indexing
```

Markers are described in `pytest.ini`. CI runs the unmarked tests first and then
everything marked `integration` or `e2e` that needs neither an optional extra nor
outside data. Tests that need the jobs extra carry both `jobs` and
`optional_dependency`, so CI and `just test-jobs` select them.

- No test loads a real model; the end-to-end pipeline test fakes the backend
  containers.
- Call the code under test. A test that builds its own data, parser or copy of the
  logic and then checks that passes whatever the product does.
- If you change docs or shared schemas, add or update a drift-prevention test
  alongside the code change.

Web tests are described in [web/TESTING.md](../web/TESTING.md).
