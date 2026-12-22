# Besedy Documentation

> **Last Updated:** 2026-10-08

AGENTS.md is the starting point. These docs extend it with context that is not obvious from the code.

- [architecture.md](architecture.md) -- pipeline flow, module layers, design decisions
- [adr/](adr/README.md) -- durable architecture decision records and their status
- [Single-catalog rollout](adr/0014-single-archive-event-listening.md) -- agreed product scope and pull-request sequence for retiring radio, catalog selection and offline catalog browsing
- [data-model.md](data-model.md) -- data contracts: storage layout, transcript/diarization schemas, directory structure
- [patterns.md](patterns.md) -- development guardrails: error handling, CLI output, feature checklist, testing, common pitfalls
- [troubleshooting.md](troubleshooting.md) -- operator runbook: common pipeline errors, causes, and debug commands
- [bootstrap.md](bootstrap.md) -- new host from `git clone`: step order, GPU prerequisites, sizing, first catalog, acceptance checklist
- [rag-system.md](rag-system.md) -- ColBERT retrieval architecture and incremental sync
- [rag-oblique-eval.md](rag-oblique-eval.md) -- time-grounded evaluation for implicit retrieval queries
- [backends.md](backends.md) -- ML backend infrastructure: serving, config tuning, verification
- [gemini-finish.md](gemini-finish.md) -- what the pipeline does with a Gemini transcript and the manual step that finishes it: gaps, then autocorrection
- [web/architecture.md](web/architecture.md) -- web app stack, dev patterns, API surface
- [web/offline.md](web/offline.md) -- current Downloads/service-worker implementation and the target first-class offline Besedy mode
- [web/jobs-prefect.md](web/jobs-prefect.md) -- preferred Prefect-based jobs orchestration plan with a thin Besedy-owned API facade
- [web/recording-ingest.md](web/recording-ingest.md) -- admin recording upload processed by a host Prefect worker, with auto catalog sync
- [web/data-and-database.md](web/data-and-database.md) -- web data model, database migration safety, configuration
- [web/security.md](web/security.md) -- auth model, access control, deployment hardening
- [web/egress-isolation.md](web/egress-isolation.md) -- container egress policy: design, host install, verification
- [web/egress-control-retirement.md](web/egress-control-retirement.md) -- why the former Docker LAN egress control was removed
- [web/mcp-server.md](web/mcp-server.md) -- remote MCP server design: OAuth, access matrix, catalog resolution, telemetry, testing
- [web/mcp-tools.md](web/mcp-tools.md) -- per-tool MCP contract: arguments, result shapes, errors
- [web/mcp-follow-ups.md](web/mcp-follow-ups.md) -- deferred MCP work with the reasons it was deferred
- [review-follow-ups.md](review-follow-ups.md) -- deferred findings from the December 2026 review, with the smallest fix for each
- [web/operations.md](web/operations.md) -- deploy runbook, monitoring, environments
- [schemas/transcript.schema.json](schemas/transcript.schema.json) -- canonical transcript JSON schema
