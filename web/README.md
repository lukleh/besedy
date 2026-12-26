# Besedy Web Application

Web interface for browsing and managing audio catalogs and transcripts.

## Prerequisites

- Docker Engine with Compose v2 (BuildKit)
- Node.js 24 with npm. The `just` recipes run Prisma, the fixture generator and the checks
  on the host, so this is needed even when the app runs in Docker.
- `jq`

## Development

```bash
npm ci
mkdir -p ~/.config/lukleh/besedy
cp .env.dev.example ~/.config/lukleh/besedy/web.env.dev   # then fill it in
just dev-up && just dev-migrate && just dev-seed
```

The app then runs on `http://localhost:3001` with mock sign-in. See
[development setup](../docs/web/operations.md#development-setup) for the details,
[data and database](../docs/web/data-and-database.md) before changing the schema, and
[operations](../docs/web/operations.md) for production.

`just web-check` runs the type check, ESLint and the unit tests. After a Next.js upgrade
the type check can change the tracked `tsconfig.json`; commit that change, because
production deploys refuse a dirty `web/`.

[TESTING.md](TESTING.md) describes the tests.
