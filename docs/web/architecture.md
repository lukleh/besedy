# Web Application Architecture

> **Last Updated:** 2026-09-21

## Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                           Frontend                              │
│                    (Next.js + React)                            │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐  │
│  │ Catalog UI  │  │ Player UI   │  │ Metadata Editor         │  │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘  │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐  │
│  │ Admin UI    │  │ Auth Pages  │  │ Settings/Enums          │  │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘  │
└────────────────────────────┬────────────────────────────────────┘
                             │ HTTP/REST (authenticated)
┌────────────────────────────┴────────────────────────────────────┐
│                           Backend                                │
│                    (Next.js API Routes)                          │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │                      Auth Proxy                            │  │
│  │         (Session validation, redirects)                    │  │
│  └───────────────────────────────────────────────────────────┘  │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐  │
│  │ Catalog API │  │ Transcript  │  │ Metadata API            │  │
│  │ + Streaming │  │ API         │  │ (Curated metadata)      │  │
│  └──────┬──────┘  └──────┬──────┘  └───────────┬─────────────┘  │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐  │
│  │ Auth API    │  │ Admin API   │  │ Audit API               │  │
│  └──────┬──────┘  └──────┬──────┘  └───────────┬─────────────┘  │
│         │                │                     │                │
│         ▼                ▼                     ▼                │
│  ┌─────────────────────────────┐  ┌─────────────────────────┐   │
│  │ File System Access          │  │ PostgreSQL               │   │
│  │ (CSV, JSON, Audio files)    │  │ (Users, Access, Metadata │   │
│  │ [No client paths]           │  │  Audit logs)             │   │
│  └─────────────────────────────┘  └─────────────────────────┘   │
└─────────────────────────────────────────────────────────────────┘
```

## Technology Stack

| Layer | Technology | Notes |
|-------|------------|-------|
| Frontend | Next.js 16 (App Router), React 19 | Full-stack TypeScript |
| UI | shadcn/ui + Tailwind CSS 4 | Accessible components |
| State | TanStack Query 5 | Server state with aggressive revalidation |
| Virtualization | @tanstack/react-virtual | Transcript list virtualization |
| Audio | HTML5 audio element | Custom controls (no waveform) |
| Backend | Next.js API routes | Co-located with UI |
| Database | PostgreSQL 18 | Docker Compose |
| ORM | Prisma 7 | DB client + schema |
| Auth | Better Auth | OAuth + mock OAuth for dev/test |
| i18n | next-intl | en + cs |
| Testing | Vitest + Playwright | Unit + E2E |

## Development Rules

- Server Components are the default for auth, access, and route-boundary decisions.
- Client Components own interactive flows and the client-fetched datasets that back them.
- Use React Query for client-side fetch and mutation flows.
- Keep shareable UI state in the URL; local display preferences in `localStorage` only when established.
- Optional enrichment should fail soft instead of breaking the primary page.
- Keep runtime choices explicit (audio sources, locale); the catalog comes only from deployment configuration.
- Use the typed capability layer for access control -- no ad hoc policy logic.
- When catalog data includes host paths, rewrite through `BESEDY_PATH_MAPPINGS` before validation and access checks.
- The backend never accepts file paths from clients; it only reads paths stored in the DB or CSVs.

## Page Pattern

1. **Server page** (`web/src/app/**/page.tsx`): auth, access checks, route resolution, and any stable render-time data that is worth loading on the server.
2. **Client child** (colocated client component): interactive state, mutations, and client-owned datasets that need aggressive revalidation or share a React Query cache.
3. **Shared UI** (`web/src/components/`): reusable components.

Current catalog pages use a hybrid model: the server page establishes the access boundary and resolves redirects, while the main recordings/events payloads are still fetched client-side.

## Data Fetching

| Need | Approach |
|------|----------|
| Render-time data | Server Component + direct Prisma access when the data is stable enough to load once at render time |
| Interactive fetch | React Query `useQuery` |
| Write action | React Query `useMutation` |
| Shareable filters/sort/search | URL query params |
| Local display preference | `localStorage` |
| App-wide UI state | React Context |

Query rules: include all dependencies in query keys, invalidate related keys after writes, keep server-side checks authoritative. For catalog/event browsing, the server still owns access checks while the primary interactive datasets remain React Query-managed on the client.

## API Route Pattern

For `web/src/app/api/**/route.ts` handlers:

1. Validate request bodies with Zod.
2. Use shared auth and capability helpers (`requireAuth()`, catalog capability checks).
3. Use shared API error helpers for bad request / not found / conflict / Prisma failures.
4. Add audit logging for sensitive mutations.

Access tiers: Public (`/api/auth/*`, `/api/health`, `/api/csp-report`) -- Authenticated (most reads) -- Admin (catalog management, admissions, admin UI) -- Superadmin (admin-role changes). Admins/superadmins hold every catalog permission in every catalog (`isCatalogAdmin`), per [ADR 0005](../adr/0005-catalog-permission-model.md).

Per-catalog authorization no longer uses an ordered access-level scale. An actor holds a `CatalogRole` (`listener`, `reader`, `corrector`, `host`, `curator`, `catalog_admin`) plus additive `extraPermissions`; every gate below asks whether a specific permission (e.g. `browse_recordings`, `edit_metadata`, `manage_access`) is present rather than whether a level is high enough. See [ADR 0005](../adr/0005-catalog-permission-model.md) for the full permission catalogue and role table, and `web/src/lib/policy/*.ts` for the gates themselves.

### Website catalog binding

The website serves one shared catalog of events, recordings and transcripts,
bound to the deployment's explicit `BESEDY_ARCHIVE_ID`. An authenticated
`GET /api/archive` returns only the configured catalog's ID and label after the
existing content-access check. The header, user menu and catalog-page validation use that response;
opening a page never reads or saves an active-catalog preference. `/catalog`
opens this catalog directly, and PWA resume ignores saved URLs for other sources.
`/admin/catalogs` opens the catalog management page (**Manage catalog** /
**Správa katalogu**). Website catalog discovery, creation, default selection and
activation controls are gone.
Source IDs remain in recording/event URLs and stored data. Display preferences
remain available; the active-catalog preference and obsolete default-source
flag have been removed from storage. The existing `/api/archive` endpoint and
`BESEDY_ARCHIVE_ID` configuration name retain their technical spelling; both
refer to the catalog. See [catalog configuration](single-archive.md).

### Catalog Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/catalogs/:id/recordings` | `browse_recordings` | List entries with filters |
| GET | `/api/catalogs/:id/recordings/filter-options` | `browse_recordings` | Dynamic filter values/counts |
| GET | `/api/catalogs/:id/recordings/:hash/entry` | Catalog access, release-scoped | Single enriched entry |
| GET | `/api/catalogs/:id/recordings/:hash/details` | `edit_metadata` | Full source details for edit UI |
| GET | `/api/catalogs/:id/recordings/:hash/audio/sources` | Catalog access, release-scoped | Audio source options and the `formats` each can be served in |
| GET | `/api/catalogs/:id/recordings/:hash/audio` | Catalog access, release-scoped to stream; `download_audio` to force a download; `original` source additionally requires `download_original_audio` | Stream or download audio; `format=aac` serves the AAC-in-MP4 copy or `404` |

- "Catalog access, release-scoped" means: the actor holds a grant on the catalog, and if that grant lacks `see_unreleased` the recording must also be published and actionable (`status=ready`); no unpublished or non-actionable rows otherwise. `browse_recordings` is carried by `curator` and `catalog_admin` by default and can otherwise only be granted as a named extra -- `listener`, `reader`, `corrector` and `host` do not have it out of the box.
- `/api/catalogs/:id/recordings/filter-options`: each filter uses all OTHER applied filters for available values. Date filters are hierarchical (months after year, days after year+month). Requests from a grant without `see_unreleased` are visibility-scoped before counts.

### Event Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/catalogs/:id/events` | Catalog access | List visible events |
| POST | `/api/catalogs/:id/events` | `manage_events` | Create event |
| GET | `/api/catalogs/:id/events/:eventId` | Catalog access | Event detail |
| PATCH/DELETE | `/api/catalogs/:id/events/:eventId` | `manage_events`; a PATCH that changes `released` additionally requires `release_events` | Update/delete event |
| POST | `/api/catalogs/:id/events/:eventId/recordings` | `manage_events` | Attach recordings |
| DELETE | `/api/catalogs/:id/events/:eventId/recordings/:audioHash` | `manage_events` | Detach recording |
| POST | `/api/catalogs/:id/events/:eventId/recordings/:audioHash/set-primary` | `manage_events` | Set primary recording |
| GET | `/api/catalogs/:id/events/unassigned` | `manage_events` | Unassigned actionable entries |
| GET | `/api/catalogs/:id/events/health` | `manage_events` | Event health counters |
| GET/POST | `/api/catalogs/:id/events/:eventId/sources` | `manage_event_sources` | List or add event source records |
| GET/PATCH/DELETE | `/api/catalogs/:id/events/:eventId/sources/:sourceId` | `manage_event_sources` | Open, edit or remove an event source |

- Event visibility is enforced server-side via shared access guards (`requireCatalogEventsAccess` in `web/src/lib/catalog-events/access.ts`).
- Event sources are editorial material, so every source route, reads included, asks `manage_event_sources` (carried by `curator` and `catalog_admin`); `manage_access` does not reach them. The event detail response's `canManageSources` flag follows the same permission.
- For a grant without `see_unreleased`, an event is visible only once released, with a published, actionable primary recording; a grant holding `see_unreleased` (`curator`, `catalog_admin`) sees every event regardless of release state.
- Release is a second gate on top of edit. `canReleaseEvent` in `web/src/lib/policy/event.ts` asks `release_events`; the PATCH route reaches it only after the `manage_events` check, so an actor needs both to release. The event detail response's `canRelease` flag drives the release control in the editor. Both permissions sit on `curator` and `catalog_admin` today and neither is grantable as an extra, so no current grant holds one without the other.

The event page offers its preferred recording without a recorder switcher.
Editors inspect alternate captures and choose the preferred one in the event
editor. Direct recording links retain their exact audio hash for search,
transcript variants, correction and saved positions. Online and downloaded
events render through the same `EventDetail` and `RecordingContent` components;
the local source supplies only the capture saved in that event's download
package, even when another recording is now preferred or is also downloaded.
When a download starts from a playing recording, its explicit hash must still
belong to the event. A changed assignment asks the person to reload instead of
silently downloading another capture.

### Transcript Endpoints

All four routes first require the recording itself be visible (catalog access, release-scoped, as in the Catalog Endpoints table above), then the permission below.

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/catalogs/:id/recordings/:hash/transcript` | `read_transcripts`; a non-default backend additionally requires `see_transcript_variants`; the `speaker` field on segments additionally requires `see_speakers`. For a recording in correction scope (ADR 0006) the default is the published corrected transcript, `corrected/published`; before publication the listing carries correction progress and no text | Transcript or available backends |
| GET | `/api/catalogs/:id/recordings/:hash/transcript/speakers` | `read_transcripts` + `see_speakers` | Diarization or available backends |
| GET | `/api/catalogs/:id/recordings/:hash/transcript/formats` | `read_transcripts` | Available download formats |
| GET | `/api/catalogs/:id/recordings/:hash/transcript/download` | `read_transcripts` + `download_transcripts`; `original=1` additionally requires `download_original_transcript` and delivers the machine text underneath, or the frozen source once correction started | Download transcript sidecar |

Semantic search is catalog-wide rather than per recording:

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| POST | `/api/catalogs/:id/search` | `read_transcripts` + `search_transcripts` | Semantic transcript search, release-scoped to what the grant may read |

- `canUseCatalogRag` in `web/src/lib/policy/catalog.ts` requires both, so search is never broader than reading. Every role that reads also searches today; the second permission exists so a reading-only role can be defined later.
- MCP transcript search does not consult this gate or any per-catalog permission; see [mcp-server.md](mcp-server.md).

### Metadata Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/catalogs/:id/recordings/:hash/metadata` | Catalog access, release-scoped | Get curated metadata |
| PUT | `/api/catalogs/:id/recordings/:hash/metadata` | `edit_metadata` | Upsert curated metadata |
| DELETE | `/api/catalogs/:id/recordings/:hash/metadata` | `edit_metadata` | Delete curated metadata |
| GET/POST | `/api/catalogs/:id/metadata/recorders` | Catalog access / `manage_lookups` | List or create recorders |
| GET/PUT/DELETE | `/api/catalogs/:id/metadata/recorders/:itemId` | Catalog access / `manage_lookups` | Manage recorder |
| GET/POST | `/api/catalogs/:id/metadata/locations` | Catalog access / `manage_lookups` | List or create locations |
| GET/PUT/DELETE | `/api/catalogs/:id/metadata/locations/:itemId` | Catalog access / `manage_lookups` | Manage location |
| GET/POST | `/api/catalogs/:id/metadata/albums` | Catalog access / `manage_lookups` | List or create albums |
| GET/PUT/DELETE | `/api/catalogs/:id/metadata/albums/:itemId` | Catalog access / `manage_lookups` | Manage album |

### Transcript Correction Endpoints

Human transcript correction ([ADR 0006](../adr/0006-transcript-correction.md)).
Recording routes are release-scoped like the reading routes; each additionally
requires the named catalog permission.

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/catalogs/:id/correction-guide` | `correct_transcripts` or `manage_catalog_config` | The catalog's correction guide, or the built-in default |
| PUT | `/api/catalogs/:id/correction-guide` | `manage_catalog_config` | Append a guide revision; takes effect at once |
| GET | `/api/catalogs/:id/recordings/:hash/correction` | `correct_transcripts` | Correction state: workspace, progress, resume position, publication eligibility, in-flight publication |
| POST | `/api/catalogs/:id/recordings/:hash/correction` | `correct_transcripts` | Start correction: freeze the default machine transcript and import its segments |
| DELETE | `/api/catalogs/:id/recordings/:hash/correction` | `manage_catalog_config` | Archive the workspace with a reason so a new one can be started |
| GET | `/api/catalogs/:id/correction/overview` | `correct_transcripts` | Correction across the catalog: every live workspace with its progress, this person's share, its work stage and what readers see, plus the primary recordings nobody has started. Limited to the recordings and released events the caller may see |
| GET | `/api/catalogs/:id/recordings/:hash/correction/spans` | `correct_transcripts` | Paged spans with derived state |
| GET | `/api/catalogs/:id/recordings/:hash/correction/strip` | `correct_transcripts` | Every span's position, state and whether it still wants this person, without text, for the strip over the whole recording |
| PUT | `/api/catalogs/:id/recordings/:hash/correction/presence` | `correct_transcripts` | The page's heartbeat: the workspace it shows, the span this person is on and whether they have unsaved wording; answers with where the others are, or `WORKSPACE_ARCHIVED` when that workspace is no longer the active one. Advisory, takes no workspace lock |
| DELETE | `/api/catalogs/:id/recordings/:hash/correction/presence` | `correct_transcripts` | This person left the page showing `?workspace=`; clears nothing when that is not the active workspace |
| GET | `/api/catalogs/:id/recordings/:hash/correction/spans/:spanId` | `correct_transcripts` | Span history: revisions, decisions, comments |
| POST | `/api/catalogs/:id/recordings/:hash/correction/spans/:spanId` | `correct_transcripts` | Approve, disapprove, withdraw, or save and approve, against an expected revision |
| POST | `/api/catalogs/:id/recordings/:hash/correction/spans/:spanId/comments` | `correct_transcripts` | Add a comment |
| GET | `/api/catalogs/:id/recordings/:hash/correction/publication` | `publish_transcript` | Publications of the workspace and their state |
| POST | `/api/catalogs/:id/recordings/:hash/correction/publication` | `publish_transcript` | Publish or republish; resumes a publication that stalled |
| DELETE | `/api/catalogs/:id/recordings/:hash/correction/publication` | `publish_transcript` | Unpublish: withhold the reader transcript and durably restore machine search; retry resumes a pending unpublish |
| POST | `/api/catalogs/:id/recordings/:hash/correction/publication/recover` | `manage_catalog_config` | Reconcile or roll back a publication |

A check is made of pieces: segments cut from the transcribed speech, and gaps of at least 10 s between them, before the first or after the last (ADR 0018). Both are rows of `transcript_span`, told apart by `kind`, and every route above serves either. A gap has no machine text, words or speech regions; it can be approved without listening, is left out of the training export, and is left out of a published transcript while its text is empty.

A span's state is derived in one SQL query, `spanStatesSql` in `web/src/lib/correction/span-state-sql.ts`. The span listing, the progress and resume figures, the publication check, the overview and the strip all read it, so no second statement of the two-approval rule exists in application code. It is exercised against a real database by `npm run test:correction-smoke`.

Correction exposes one logical current publication. Publish activates the same
snapshot for readers and search after the index confirms it. Unpublish clears
both retained database pointers, removes the filesystem index-source pointer,
and submits the existing `withdraw` index operation. Its durable token remains
until the worker confirms machine text, so a failed or interrupted Unpublish can
be retried. Publishing and workspace archiving wait for that confirmation.
Republishing unchanged text creates and indexes a new snapshot. The workspace
response exposes `publicationId`, `canUnpublish` and `unpublishPending`; separate
reader-only publication controls are not exposed.

`edit_metadata` (curated metadata of one recording) and `manage_lookups` (the recorder, location and album rows, per [ADR 0007](../adr/0007-per-catalog-lookups.md)) are both carried only by `curator` and `catalog_admin`, and neither can be granted as an extra. "Catalog access" for a plain read means any active grant on the catalog, or `isCatalogAdmin` -- there is no per-recording release scoping on the lookup/filter endpoints.

### Catalog Management Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/archive` | Auth and catalog access | Resolve the configured catalog |
| GET/PUT | `/api/catalogs/:id` | `manage_catalog_config`; changing source paths needs system admin | Read or update the bound source settings |
| GET/POST | `/api/catalogs/:id/access` | `manage_access` | List/grant access |
| PUT/DELETE | `/api/catalogs/:id/access/:userId` | `manage_access` | Update/revoke access |
| GET/POST | `/api/catalogs/:id/pending-catalog-grants` | `manage_access` | List or create pending grants |
| PUT/DELETE | `/api/catalogs/:id/pending-catalog-grants/:email` | `manage_access` | Manage pending grant |

Catalog list/create/discover and source deactivation APIs are retired. Initial
source registration is an explicit operator command; see
[catalog bootstrap](single-archive.md#registering-a-source-on-a-new-database).

- POST pending-catalog-grants: if the email belongs to an existing user, access is granted directly.
- `manage_access` is carried by `host` and `catalog_admin` only (not `curator`). Two permissions are protected: `manage_access` and `see_unreleased`. A holder of `manage_access` may grant, update, restore, or revoke only a role that carries neither protected permission -- today `listener`, `reader`, or `corrector` -- and the same protected-permission test applies to the role being replaced; revocation ignores extras on the existing grant, so a `host` can still cut off a `reader` carrying an administrator-assigned extra. Only `catalog_admin` (or a system admin/superadmin) may grant a role carrying a protected permission (`host`, `curator`) or assign extra permissions, and nobody may change their own access. See `canGrantCatalogGrant` / `mayPassOnGrant` in `web/src/lib/policy/catalog.ts` and the "Granting rule" section of [ADR 0005](../adr/0005-catalog-permission-model.md) for the full rule.

### Admin Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/admin/users` | Admin | List real portal users |
| GET | `/api/admin/users/stats` | Admin | User stats |
| GET/PATCH | `/api/admin/users/:id` | Admin | User details / status update |
| PUT/DELETE | `/api/admin/users/:id/admin-role` | Superadmin | Toggle admin flag |
| GET/POST | `/api/admin/portal-admissions` | Admin | List or create pending admissions |
| GET/PATCH/DELETE | `/api/admin/portal-admissions/:email` | Admin | Manage pending admission |
| POST | `/api/admin/portal-admissions/reset` | Admin | Reset claimed admission |
| GET | `/api/admin/audit` | Admin | Audit logs (filtered) |
| GET | `/api/admin/audit/:id` | Admin | Single audit log |

- `pending` in user stats counts `portal_admission.status = PENDING`, not `users.status = PENDING`.

### Admin Ingest Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| GET | `/api/admin/ingest?catalogId=&limit=` | Admin | List recording intakes (live Prefect state overlaid) |
| POST | `/api/admin/ingest/uploads` | Admin | Open a chunked upload (`catalogId`, `filename`, `sizeBytes`) |
| PUT | `/api/admin/ingest/uploads/:intakeId/chunks/:index` | Admin | Store one sequential raw-body chunk as an immutable part |
| POST | `/api/admin/ingest/uploads/:intakeId/finalize` | Admin | Assemble and verify the upload, then submit the ingest job |
| DELETE | `/api/admin/ingest/uploads/:intakeId` | Admin | Abort an unsubmitted upload |
| POST | `/api/admin/ingest/:intakeId/remove` | Admin | Remove an ingested recording and catalog-owned derived data (worker flow), or just the upload files |
| POST | `/api/internal/ingest/:intakeId/complete` | Job service bearer | Worker completion callback; re-syncs the catalog on success |
| POST | `/api/internal/ingest/:intakeId/progress` | Job service bearer | Worker step report for an active ingest or removal; display only |
| POST | `/api/internal/correction/index-sync/complete` | Job service bearer | Worker report after a correction index sync; moves the publication pointers once search holds the text |
| POST | `/api/internal/correction/prepare` | Job service bearer | Start a recording's transcript check from a named machine transcript (`catalogId`, `audioHash`, `sourceBackend`, optional `archiveReason` to archive the recording's live workspace and replace it, with `archiveHumanWork` when that workspace holds work by people) |

See [recording-ingest.md](recording-ingest.md) for the end-to-end flow.

### Auth, Preferences, and Utility Endpoints

| Method | Endpoint | Access | Description |
|--------|----------|--------|-------------|
| * | `/api/auth/*` | Public | Better Auth (session, signin, callback) |
| GET | `/api/archive` | Auth + catalog access | Configured catalog ID and label |
| GET/PATCH | `/api/preferences` | Auth | Get/update display preferences; no active-catalog selection |
| GET | `/api/me/permissions` | Auth | Current user's permission flags |
| GET | `/api/health` | Public | Health check |
| GET | `/api/version` | Public | Build version and commit info |
| POST | `/api/csp-report` | Public | CSP violation reports |

### Further Endpoints

The tables above list the main endpoints. The complete inventory is the set of
`web/src/app/api/**/route.ts` files, and `tests/unit/api-route-guards.test.ts`
fails when one of them has no known guard (see
[security.md](security.md#route-protection)). Each route handler decides who may
call it. Endpoints not listed above:

| Method | Path | Purpose |
| ------ | ---- | ------- |
| GET | `/api/catalogs/:id/capability` | Lightweight capability flags for navigation |
| GET | `/api/catalogs/:id/features` | Event and recording capabilities for the caller in this catalog |
| GET | `/api/catalogs/:id/status` | `lastModifiedAt` and entry count for change detection |
| GET | `/api/catalogs/:id/users` | User search for the access-grant dialog |
| GET | `/api/catalogs/:id/transcript-export` | Download the catalog's visible transcripts (`zip` or `txt`) |
| GET/PUT | `/api/catalogs/:id/recordings/:hash/progress` | Playback progress |
| PATCH | `/api/catalogs/:id/recordings/:hash/ready` | Manual publication toggle (`publish_recording`) |
| POST | `/api/catalogs/:id/events/from-recording` | Create an event from a recording |
| GET | `/api/catalogs/:id/recordings/:hash/transcript/compare` | All transcript lanes for timeline comparison |
| GET | `/api/catalogs/:id/events/:eventId/artwork` | The event's published artwork (required WebP copy) |
| GET/POST | `/api/catalogs/:id/events/:eventId/artworks` | List and add artwork candidates; `…/artworks/:artworkId` (DELETE) and `…/image` (GET; `?size=original` for the stored original) sit below it |
| PUT/DELETE | `/api/catalogs/:id/events/:eventId/artwork-publication` | Publish or unpublish artwork |
| GET/POST | `/api/mcp` | MCP server endpoint (when MCP is enabled) |
| GET/PATCH | `/api/notifications` | Event notifications; `/api/notifications/subscribe` (POST/DELETE) manages push subscriptions |
| GET | `/api/auth-complete/session` | Whether the caller is signed in, during the sign-in handoff |
| POST | `/api/web-update-events` | Web update banner events |
| POST | `/api/csp-report/client-error` | Client error reports from the error boundary |
| GET | `/api/admin/catalog-sync` | Latest catalog sync state (POST runs a sync) |
| GET | `/api/admin/audit/analytics` | Activity analytics for charts |
| GET | `/api/admin/client-errors` | Client error list |
| GET | `/api/admin/dashboard/stats` | Dashboard statistics |
| GET | `/api/admin/corrections` | Correction across the catalog with who did what: every recording's progress, each person's latest activity and recent pace (work in archived checks included), whose first pass waits for a second person, and the oldest disputed spans |
| GET | `/api/admin/mcp-usage` | MCP tool usage |
| GET/PUT | `/api/admin/transcript-backends` | Discovered transcript backends and their priorities |
| GET | `/api/admin/users/:id/catalog-access` | A user's catalog access |

### Common Query Params

- Catalog-scoped routes take the catalog from the path (`/api/catalogs/:id/…`) and answer `404` for an unknown or inactive catalog. None reads a `group` query parameter or falls back to another catalog.
- `page`, `limit`: pagination. `sort`, `dir`: sorting.

### Error Responses

Endpoints return `{ "error": "Human-readable message" }`. Some include additional fields; there is no single global error envelope.

## Catalog Capabilities

`src/lib/features/capabilities.ts` computes event and recording capabilities
from the active catalog, the caller's grant, and administrative access.
`GET /api/catalogs/:id/features` exposes those flags to navigation through
`src/hooks/use-catalog-features.ts`. Route handlers independently enforce the
same catalog permissions and publication visibility; hiding a button is never
an authorization check.

## Routes & Access

| Page | Route | Access |
|------|-------|--------|
| Home | `/` | Auth (redirects to active catalog or admin) |
| Catalog | `/catalog/[catalogId]` | Catalog access (any active grant, or `isCatalogAdmin`); `?tab=recordings` additionally requires `browse_recordings` |
| Event Detail | `/catalog/[catalogId]/event/[eventId]` | Catalog access |
| Event Edit | `/catalog/[catalogId]/event/[eventId]/edit` | `manage_events` |
| Recording | `/catalog/[catalogId]/recording/[hash]` | Catalog access, release-scoped (transcripts: `read_transcripts`) |
| Recording Edit | `/catalog/[catalogId]/recording/[hash]/edit` | `edit_metadata` |
| Correction | `/catalog/[catalogId]/recording/[hash]/correction` | `correct_transcripts`; the working surface for a recording in correction scope (ADR 0006) |
| Catalog Settings | `/catalog/[catalogId]/settings` | Separately gated cards, page opens if any applies: access card needs `manage_access`; configuration card needs `manage_catalog_config` (`catalog_admin` wildcard only); event health card needs `manage_events`; transcript-exports card needs `bulk_export_transcripts`; correction-guide card needs `manage_catalog_config`; lookups card needs `manage_lookups` and an active catalog; the header and user-menu link follows the same rule |
| Catalog Lookups | `/catalog/[catalogId]/settings/metadata/{recorders,locations,albums}` | `manage_lookups` on an active catalog; without it redirects to `/catalog/[catalogId]`; an inactive catalog is not found |
| User Settings | `/settings` | Auth |
| Admin | `/admin` | Admin |
| Admin Ingest | `/admin/ingest` | Admin |
| Admin Corrections | `/admin/corrections` | Admin; who is correcting what, per event day and per person, and what waits for a second pass, is disputed, stalled or ready to publish. Read-only |
| Sign In | `/auth/signin` | Public |

- Auth proxy (`src/proxy.ts`) redirects unauthenticated users to `/auth/signin`.
- Catalog access is enforced by API routes; pages may render but show errors if access is denied.
- `/catalog/[catalogId]` is events-first by default: viewing events only needs catalog access, while the recordings list needs the `browse_recordings` permission, which `curator` and `catalog_admin` carry by default and any role can otherwise be granted as a named extra.

## Responsive Design

The app uses a **hybrid** responsive system. Primary mobile/desktop divider is
`768px` (`md:` / `@[768px]`).

- **Viewport media queries + state gating** — for interactive components with
  popups/drawers (`ResponsiveSelect`, `ResponsiveMenu`, `NotificationBell`).
  Both the desktop and mobile DOM trees are always rendered; the inactive
  trigger is hidden with CSS (`md:contents` / `md:hidden`). **Critically, the
  portal `open` state is gated** (`const desktopOpen = isDesktop ? open : false`):
  portals escape a parent's `display:none`, so without gating both a
  DropdownMenu and a Drawer could open at once (z-index/overlap and two-open-
  dialog a11y bugs). `useIsDesktop()` (`hooks/use-media-query`) drives this via
  `useSyncExternalStore` and returns `false` during SSR for safe hydration — it
  gates state, not conditional rendering.
- **CSS container queries** (`@container/catalog` + `@[768px]/catalog:...`) —
  for content areas like `CatalogList` that occupy real width and involve no
  portals; sizing adapts to available space rather than viewport.
- Use `md:contents` (not `md:block`) for the desktop wrapper so it doesn't add a
  layout box inside flex/grid; the child component controls its own display.

**`landscape-mobile` variant:** phones in landscape are ≥768px wide but should
still show mobile UI. Defined in `globals.css` as
`@media (min-width: 768px) and (max-height: 499px)`; pair it with the viewport
classes (`hidden md:block landscape-mobile:hidden` for desktop-only,
`md:hidden landscape-mobile:block` for mobile-only). Notched devices use the
`safe-top` / `safe-bottom` utilities (`env(safe-area-inset-*)`).

## PWA Install & Update Banners

Behavior with non-obvious rules (UI in `components/pwa/install-banner.tsx`,
`components/update-banner.tsx`; state in `contexts/service-worker-context.tsx`):

- **Install banner** shows only when: user is logged in, route is not under
  `/auth`, a native `beforeinstallprompt` was captured, not already installed,
  and not previously dismissed. Dismissal is permanent in `localStorage`
  (`pwa-install-dismissed`). On platforms with no native prompt (Safari/iOS) the
  banner stays hidden; the user-menu install item provides manual instructions.
- **Update banner** shows only to **logged-in** users when an update is
  available and not dismissed. **Logged-out sessions never see it and
  auto-apply updates** (SKIP_WAITING) to avoid stale sign-in pages.
- **Updates auto-apply after a deadline** (default 24h from detection) once the
  tab is hidden or the user is idle (default 5min, checked every 30s). They
  wait while audio plays on a recording or correction page, during an offline
  download and during an admin recording upload, and for 5 more minutes after
  the last of these ends, so a pause does not reload the page. These blockers
  are shared across tabs through `BroadcastChannel` and hold back automatic
  updates only. An update that has already started (activated from another tab,
  or waiting for the connection) continues as soon as the blockers clear, and
  the banner says so. An update the user asks for is never held back, and
  unsaved edits do not block updates: correction drafts are kept in
  `localStorage` and survive the reload. Every activation first proves
  `/api/version` is reachable instead of trusting `navigator.onLine`, and a
  failed probe retries every 30 seconds. A manually requested retry falls back
  to automatic blocker policy until the user explicitly requests it again; the
  waiting banner can also cancel the retry. If browser
  activation takes longer than 8 seconds, the banner becomes dismissible while
  activation continues in the background and records an `ACTIVATION_DELAYED`
  telemetry event. The version-scoped state is
  stored under `besedy-sw-update-state`; a **newer web version clears an older
  dismissal** so the banner reappears.
- **Update detection:** the provider polls `/api/version` with
  `cache: "no-store"` and compares the returned `webVersion` against the
  version embedded in the running client. `WEB_VERSION` is derived from
  allowlisted production inputs and public build configuration, so unrelated
  repository commits, tests, and documentation do not prompt a web update.
  `/sw.js` is registered with `updateViaCache: "none"`, stamped with the same
  web version, and reports that identity before activation so a stale waiting
  worker cannot be mistaken for the current target.

## PWA Launch

The installed app resumes on the page the listener last had open (logic in
`lib/pwa/last-route.ts`):

- `components/pwa/last-route-tracker.tsx` records each page under
  `/catalog/…` or `/settings` in the first-party `besedy_last_route` cookie
  (90 days). Auth, API, admin, `/downloads` and the bare `/catalog` index are
  never recorded. Parameters that act once when a page opens, such as a
  bookmark's or search result's position, are left out. Sign-out clears the
  cookie.
- The manifest's `start_url` is `/catalog?launch=pwa`. Only that marked launch
  makes the `/catalog` index redirect, server-side, to the recorded page; the
  Library link, notifications and sign-in still land on the catalog list. The
  explicit `id: "/catalog"` keeps the identity browsers derived from the
  earlier `start_url`, so existing installs update in place. iOS keeps the
  `start_url` from when the app was added to the Home Screen, so older iOS
  installs resume only after being re-added.
- Offline launches still open the local-mode shell, which routes by pathname
  and ignores the marker.
- Playback position is restored separately, per recording, from
  `localStorage` (`lib/playback-position.ts`). A link that names a position
  (`?seek=`) opens there instead and leaves the address once the player is
  there; the saved position stays until the listener plays or seeks.

## Offline

Offline mode is documented in [offline.md](offline.md). Its **Current
implementation** section describes the production Downloads library: the
page-side download manager (`lib/offline/download-manager.ts`), IndexedDB
registry, chunked audio cache, and session-free `/downloads` shell. The same
document defines the target first-class offline mode, in which normal Besedy
pages use online or local content sources rather than a separate offline page.

Catalog staleness markers are unrelated to downloads: `useCatalogStatus`
stores `lastModifiedAt` in `localStorage` to detect server-side changes while
online.
