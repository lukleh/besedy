# Besedy Web Application

The Next.js app of [Besedy](../README.md). People browse events, listen to recordings,
read along, search what was said, and save recordings for offline listening. People
with the permission correct transcripts, and administrators manage access and upload
recordings. It also serves the read-only MCP endpoint for AI agents.

## Prerequisites

- Docker Engine with Compose v2 (BuildKit)
- Node.js 24 with npm. The `just` recipes run Prisma, the fixture generator and the checks
  on the host, so this is needed even when the app runs in Docker.
- `jq`

## Try it with test data

The test stack makes its own small catalog and users. It also needs
`ffmpeg`.

```bash
npm ci
npm run prisma:generate
npm run test:e2e:generate   # test recordings and catalog
mkdir -p ~/.config/lukleh/besedy
cp .env.test.example ~/.config/lukleh/besedy/web.env.test
just test-up
```

Open `http://localhost:3002` and sign in, for example as `reader@besedy.test`. The other
users are in `prisma/test-data.ts`. `just test-down` stops it.

## Development

Development runs on `http://localhost:3001` with a catalog of your own and mock sign-in.
Follow [development setup](../docs/web/operations.md#development-setup): the source has to
be registered before the test users can be created. See also
[data and database](../docs/web/data-and-database.md) before changing the schema, and
[operations](../docs/web/operations.md) for production.

`just web-check` runs the type check, ESLint and the unit tests. After a Next.js upgrade
the type check can change the tracked `tsconfig.json`; commit that change, because
production deploys refuse a dirty `web/`.

[TESTING.md](TESTING.md) describes the tests.
