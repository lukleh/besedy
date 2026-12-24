# Tests

The test suite covers the Python pipeline, workflow orchestration, transcript
validation, and web integration helpers.

## Quick Start

```bash
# Run the full Python suite
uv run pytest

# Run a focused parser test
uv run pytest tests/test_cli_parser.py::TestCatalogParserStructure::test_subcommand_names -v

# Skip slower or environment-heavy cases
uv run pytest -m "not slow and not integration and not e2e"

# Jobs API, ingest, correction indexing, and runtime integration coverage
just test-jobs -q
```

## Suite Layout

- `test_cli_*` and `test_analyze_cli.py`: parser, dispatch, and JSON output checks
- `test_audio_*`, `test_catalog_*`, `test_pipeline*.py`: core pipeline and catalog behavior
- `test_workflow_*`, `test_real_subprocess.py`: workflow runners and argument handling. No test loads a real model;
  the end-to-end pipeline test fakes the backend containers
- `test_validation_schema.py`, `test_repetition.py`, `test_subtitles.py`: transcript analysis and validation logic
- `test_rag_*`, `test_speaker_*`: retrieval and speaker-matching coverage

## Markers

Markers live in `pytest.ini`:

- `integration`: needs external tools such as `ffmpeg`
- `slow`: long-running scenarios
- `e2e`: end-to-end pipeline coverage
- `jobs`: jobs API, host-worker, and runtime coverage, selected by the jobs CI lane

CI runs the unmarked tests first and then everything marked `integration` or
`e2e` that needs neither an optional extra nor outside data.

Tests that require the jobs extra carry both `jobs` and `optional_dependency`.
Keep new jobs integration tests marked `jobs` so CI and `just test-jobs`
pick them up through the same selector.

Examples:

```bash
uv run pytest -m "not slow" -q
uv run pytest -m integration tests/test_archive.py -v
```

## Web-Related Tests

- Unit tests: run `npm run test` from `web/`
- E2E tests: run `npm run test:e2e` from `web/`
- Seeded auth users live in `web/prisma/test-data.ts`
- Playwright auth helpers live in `web/tests/e2e/helpers/auth.ts`

## Adding Tests

- Put reusable fixtures in `tests/conftest.py` or `tests/helpers/`
- Prefer small unit tests first; add markers only when a test truly needs extra tooling
- Call the code under test. A test that builds its own data, parser or copy of the logic and then checks that
  passes whatever the product does
- If you change docs or shared schemas, add or update a drift-prevention test alongside the code change
