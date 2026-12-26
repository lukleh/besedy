# Besedy Documentation

These pages hold what the code cannot say: reasons, limits, outside systems, and
steps done by hand. Commands and conventions are in [AGENTS.md](../AGENTS.md).

**Pipeline**

- [architecture.md](architecture.md): design decisions and their reasons
- [data-model.md](data-model.md): on-disk contracts;
  [transcript.schema.json](schemas/transcript.schema.json) is the transcript format
- [backends.md](backends.md): ML backends, ColBERT, tuning, rollout
- [rag-system.md](rag-system.md): search index and its incremental sync;
  [rag-oblique-eval.md](rag-oblique-eval.md) measures it
- [gemini-finish.md](gemini-finish.md): finishing a Gemini transcript by hand
- [patterns.md](patterns.md): conventions for new code

**Web app**

- [web/architecture.md](web/architecture.md): rules for pages, routes, PWA
- [web/data-and-database.md](web/data-and-database.md): sync, corrections, migrations
- [web/single-archive.md](web/single-archive.md): the deployment's catalog, registering a source
- [web/security.md](web/security.md): authentication, access control, deployment hardening
- [web/offline.md](web/offline.md): downloads and offline mode
- [web/mcp-server.md](web/mcp-server.md) and [web/mcp-tools.md](web/mcp-tools.md):
  MCP access, and what the tool schemas do not say
- [web/recording-ingest.md](web/recording-ingest.md): admin uploads and the host worker

**Operations**

- [bootstrap.md](bootstrap.md): a new host, in order
- [web/operations.md](web/operations.md): deploy, rollback, monitoring, backups
- [web/docker-container-topology.md](web/docker-container-topology.md): containers,
  networks, Prefect jobs
- [web/egress-isolation.md](web/egress-isolation.md): container egress policy
- [troubleshooting.md](troubleshooting.md): pipeline errors
- [Renaming a transcript backend key](migrations/renaming-a-transcript-backend-key.md)
- [Retiring obsolete pipeline inputs](migrations/retiring-legacy-pipeline.md)

**Decisions and open work**

- [adr/](adr/README.md): decision records
- [review-follow-ups.md](review-follow-ups.md) and
  [web/mcp-follow-ups.md](web/mcp-follow-ups.md): deferred work
