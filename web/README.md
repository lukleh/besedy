# Besedy Web Application

Web interface for browsing and managing audio catalogs and transcripts.

## Prerequisites

- Docker Engine with Compose v2 (BuildKit)
- Node.js 24 with npm. The `just` recipes run Prisma, the fixture generator,
  and the checks on the host, so this is needed even when the app runs in Docker.
- `jq` (used by `scripts/run_web_compose.sh` to validate the rendered Compose project)

## Environment Configuration

The app uses a single `APP_ENV` variable to control runtime behavior:
- `development` - Development mode, no auth rate limiting
- `test` - E2E test mode, no auth rate limiting
- `production` - Real OAuth, full security hardening

## Development

Development runs on **port 3001** with hot reload enabled.

For local Node.js development and checks, install the locked dependencies:

```bash
npm ci
npm run check
npm run test
```

The normal development, build, type-check, and test commands generate the
ignored Prisma client automatically from `prisma/schema.prisma`, so a fresh
checkout does not need to carry generated files.

`npm run type-check` (also run by `just web-check`) first runs `next typegen`,
which writes the ignored `.next/types/` and `next-env.d.ts`. After a Next.js
upgrade it can also update the tracked `tsconfig.json`; commit that change,
because production deploys refuse dirty `web/` sources.

First run: copy `.env.dev.example` to `~/.config/lukleh/besedy/web.env.dev`
and fill it in, then start the stack, apply migrations, and seed the mock OAuth
users (see [docs/web/operations.md](../docs/web/operations.md#development-setup)):

```bash
just dev-up && just dev-migrate && just dev-seed
```

```bash
# Start development environment
bash ../scripts/run_web_compose.sh development up -d

# View logs
bash ../scripts/run_web_compose.sh development logs -f web

# Shell into container
bash ../scripts/run_web_compose.sh development exec web sh

# Stop (keeps data)
bash ../scripts/run_web_compose.sh development down
```

Or use just commands:
```bash
just dev-up          # Start
just dev-logs        # View logs
just dev-shell       # Shell access
just dev-down        # Stop
```

### Database Operations

```bash
# Open Prisma Studio (DB GUI on port 5555)
bash ../scripts/run_web_compose.sh development exec web npx prisma studio

# Run pending migrations
bash ../scripts/run_web_compose.sh development exec web npx prisma migrate deploy

# Create new migration after schema changes
bash ../scripts/run_web_compose.sh development exec web npx prisma migrate dev --name <migration_name>

# Reset database (WARNING: deletes all data)
bash ../scripts/run_web_compose.sh development exec web npx prisma migrate reset --force
```

### Database Migrations Workflow

All schema changes go through Prisma migrations:

1. **Modify schema**: Edit `prisma/schema.prisma`
2. **Create migration**: `npx prisma migrate dev --name descriptive_name`
3. **Test in dev**: Verify changes work correctly
4. **Apply to prod**: `npx prisma migrate deploy` (or via SQL for prod)

**Production migrations** require the migrator user credentials:
```bash
# Apply migrations to production
bash ../scripts/run_web_compose.sh production exec -T db \
  psql -U besedy_migrator -d besedy < prisma/migrations/<migration_dir>/migration.sql

# Then register in migrations table
bash ../scripts/run_web_compose.sh production exec db \
  psql -U besedy_migrator -d besedy -c "INSERT INTO _prisma_migrations ..."
```

**Never use `db push` in production** - always use migrations for reproducibility.

### Audio File Access

Audio and data paths are configured in the resolved development env file
(`BESEDY_WEB_ENV_DEV` or `~/.config/lukleh/besedy/web.env.dev`). See
`.env.dev.example` for the template.

## Production

Production runs on **port 3000** with an optimized standalone build.

For exposing to the internet via Cloudflare Tunnel, see [docs/web/operations.md](../docs/web/operations.md).

### Initial Setup

The full ordered procedure for a new host is in
[docs/web/operations.md](../docs/web/operations.md#first-deployment-on-a-new-host).

```bash
# Host-side dependencies used by the deploy's checks and migrations
npm ci

# Create production config from template
mkdir -p ~/.config/lukleh/besedy
cp .env.prod.example ~/.config/lukleh/besedy/web.env.prod
cp besedy.container.toml.example ~/.config/lukleh/besedy/besedy.container.toml
chmod 644 ~/.config/lukleh/besedy/besedy.container.toml
# Read by prod-build even for web-only deploys; set BESEDY_JOB_SERVICE_SECRET
cp ../jobs-service/.env.prod.example ~/.config/lukleh/besedy/jobs.env.prod

# Edit with actual values:
# - CONFIG_FILE: the absolute path to the external besedy.container.toml above
# - APP_ENV=production
# - POSTGRES_PASSWORD: strong password
# - AUTH_SECRET: random 32-byte secret (openssl rand -base64 32)
# - AUTH_GOOGLE_ID/AUTH_GOOGLE_SECRET: required for production sign-in
# - TEXT_DATA_DIR: path to catalogs and transcripts
# - AUDIO_DIR: path to audio files
# - AUTH_URL: your production URL (required for OAuth)
```

Existing installations that switch the default Faster-Whisper workflow to
automatic language detection must also set
`RAG_BACKEND_KEY=faster-whisper/large-v3@silero_vad_v6@lang-auto`. This keeps
web search, transcript export, and the canonical MCP transcript pointed at the
language-aware transcript tree. MCP does not fall back to another stored
transcript when this canonical transcript is absent.

### Deploy

```bash
just prod-deploy     # Full deploy with migrations
just prod-up         # Start (assumes already built)
just prod-rebuild    # Rebuild and restart
```

These commands validate the external config bind before Docker can create or
replace containers. Use `prod-deploy` for releases; it rebuilds the image from
the current code and applies database migrations. Production builds must use a
clean tracked `web/` tree. Deployment derives a stable `WEB_VERSION` from
production web inputs and browser-visible build configuration, so unrelated
repository commits and web-only tests or documentation do not prompt installed
clients to update.

### Production Services

| Service | Description |
|---------|-------------|
| `web` | Next.js application (port 3000) |
| `db` | PostgreSQL 18 (internal only, not exposed) |
| `backup` | Daily database backups (keeps last 7) |
| `scanner` | Triggers catalog scan for new recordings |

### Managing Production

```bash
# View logs
bash ../scripts/run_web_compose.sh production logs -f web

# View persisted daily web logs (host bind mount)
tail -F "${WEB_LOGS_DIR}/web-$(date +%F).log"

# Restart after config changes
bash ../scripts/run_web_compose.sh production restart web

# Access database directly
bash ../scripts/run_web_compose.sh production exec db psql -U besedy

# Stop production
bash ../scripts/run_web_compose.sh production down
```

Or use just commands:
```bash
just prod-logs       # View logs
just prod-restart    # Restart web
just prod-db         # Database shell
just prod-down       # Stop
```

### Backups

Backups are stored in `${BACKUP_DIR}` (default: `${HOME}/.local/state/lukleh/besedy/web/backups`). The one-shot backup service:
- Runs once per invocation; the host's daily snapshot job invokes it (see `setup/backup/README.md`)
- Creates timestamped `.sql.gz` files
- Retains the last 7 backups

Web application logs are stored in `${WEB_LOGS_DIR}` as daily files:
- `web-YYYY-MM-DD.log`
- Rotates automatically at midnight (new file per day)
- Kept indefinitely unless you prune them manually

Before first start, ensure `${WEB_LOGS_DIR}` exists and is writable by container UID `1001`:
```bash
mkdir -p /path/to/web/logs
sudo chown -R 1001:1001 /path/to/web/logs
```

To restore:
```bash
gunzip -c backups/besedy_YYYYMMDD_HHMMSS.sql.gz | \
  bash ../scripts/run_web_compose.sh production exec -T db psql -U besedy
```

## Running Both Environments

Development and production can run simultaneously on the same machine:

| Environment | Web Port | DB Port | Containers |
|-------------|----------|---------|------------|
| Development | 3001 | 5433 | `besedy-development-*` |
| Test (E2E) | 3002 | 5434 | `besedy-test-*` |
| Production | 3000 | (internal) | `besedy-production-*` |

## Testing

### Unit Tests (Vitest)

```bash
npm run test              # Run once
npm run test:watch        # Watch mode
npm run test:coverage     # With coverage
```

`.test.ts` files run in the `node` environment and `.test.tsx` component tests
in `jsdom` (see `vitest.config.ts`). A `.ts` test of browser behaviour (DOM,
`window`, `localStorage`, `navigator`, hooks) starts with a
`/** @vitest-environment jsdom */` docblock. Without it most DOM use throws
(`document is not defined`), but code guarded by `typeof window` silently takes
its server branch, so do not rely on the error to tell you.

### E2E Tests (Playwright)

E2E tests run against a production build in an isolated Docker environment on port 3002.
Start and seed the standard test stack before invoking the Playwright runner.
The authenticated MCP suite uses its own isolated copy of the test stack.

```bash
npm run test:e2e          # Run tests (headless) against the started test stack
npm run test:e2e:ui       # Interactive UI mode
npm run test:e2e:headed   # With visible browser
```

Or use just commands:
```bash
just test-up         # Start test environment
just test-rebuild    # Rebuild the current checkout before release smoke tests
just mcp-smoke       # Rebuild and run the isolated authenticated MCP suite
just test-down       # Stop
just test-down-clean # Stop and delete volumes
```

## Environment Files

| File | Purpose |
|------|---------|
| `~/.config/lukleh/besedy/web.env.dev` | Preferred development env file |
| `.env.dev.example` | Template for development config |
| `~/.config/lukleh/besedy/web.env.test` | Preferred test env file |
| `.env.test.example` | Template for test config |
| `~/.config/lukleh/besedy/web.env.prod` | Preferred production env file |
| `.env.prod.example` | Template for production config |
| `.env.local` | Next.js local overrides (gitignored) |

Test env files copied before the web-version rollout need these entries added:

```dotenv
CONFIG_FILE=./besedy.docker.toml
CONFIG_MOUNT=/data/config/besedy.docker.toml
```

## Docker Compose Structure

The app uses a unified `docker-compose.yml` through its validating wrapper:

```bash
# Development (hot reload)
bash ../scripts/run_web_compose.sh development up -d

# Test (security hardening)
bash ../scripts/run_web_compose.sh test up -d

# Production (real OAuth, full security, backup services)
bash ../scripts/run_web_compose.sh production up -d
```

### Profiles

| Profile | Services | Used By |
|---------|----------|---------|
| `mock-oauth` | Mock OAuth provider | dev, test |
| `mock-rag` | Stand-in search service | test |
| `tools` | pgAdmin | dev (optional) |
| `backup` | Backup scheduler, scanner | prod |
