# Containers, Networks and Jobs

What runs where, and which parts may talk to each other. Each environment
(development, test, production) has its own web app, database and jobs API.
Production has its own Prefect scheduler; development and test share one. The
ColBERT query container serves development and production.

## Runtime map

```mermaid
flowchart LR
  Browser[Browser or remote MCP client] --> Web[Environment web app]
  Web --> DB[Environment PostgreSQL]
  Web --> API[Environment jobs API]
  Web --> Colbert[Shared ColBERT sidecar]
  API --> Prefect[Environment Prefect API]
  Services[Prefect background services] --> Prefect
  Prefect --> PrefectDB[Prefect PostgreSQL]
  Host[Environment host ingest worker] --> Prefect
  Host --> Web
  Host --> CLI[Catalog CLI and GPU backend containers]
```

Recording ingest, recording removal and correction index updates run outside the
web app. Prefect owns scheduling, cancellation and run history; Besedy owns the
requests and their outcome, and the web database stays authoritative for intake and
publication state. [ADR 0013](../adr/0013-jobs-runtime-after-deep-search.md)
discusses keeping Prefect.

- The **jobs API** checks the service token, submits runs and reads their state. It
  has no Docker socket, GPU, host data or credentials mounted.
- The **host worker** (`besedy-ingest-worker`, a systemd user process) runs the
  catalog CLI with the operator's Docker, GPU and host paths. It polls the work pool
  of one environment, uses the scheduler's loopback API and is in no Docker network.

## Networks

- A database joins only its own environment's network.
- Give web the full container name of its own jobs API, for example
  `http://besedy-prod-jobs-api:8390`. Development and test share a network and both answer
  to the alias `jobs-api`, so the alias can reach the wrong one.
- The host worker is in no Docker network. It uses the loopback ports of Prefect and web.
- Every bridge name starts with `br-bsdy`, so that the
  [egress policy](egress-isolation.md) covers it.

## Sharing ColBERT

Sharing is suitable only while the environments query the same catalog and index
roots and coordinate updates. Use a separate stack or host port for new formats,
models, chunking, destructive rebuilds or load experiments that could affect
production.

## Checks on the production host

```bash
docker network inspect besedy-prod-internal \
  | jq -r '.[].Containers | to_entries[] | .value.Name'
docker exec besedy-production-web wget -qO- http://besedy-prod-jobs-api:8390/health
curl -fsS http://127.0.0.1:8391/health
curl -fsS http://127.0.0.1:8192/health
curl -fsS http://127.0.0.1:3000/api/health
systemctl --user status besedy-ingest-worker
```

The production internal network holds the web app, the jobs API and ColBERT; the
database is not on it. Both Prefect database volumes are external, so
`prefect-down` and `prefect-prod-down` do not remove them.

Deployment and recovery: [operations.md](operations.md#jobs-production-runtime).
Host worker: [recording-ingest.md](recording-ingest.md#host-worker).
