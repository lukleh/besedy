# Web Security Reference

> **Last Updated:** 2026-09-17

Dense reference for agents working on auth, access control, and deployment
hardening.

- Test accounts: see AGENTS.md (seeded web auth users) and `web/prisma/test-data.ts`
- Audit action types: `AuditAction` enum in `prisma/schema.prisma`
- Path validation: `web/src/lib/security/path-validation.ts`
- Monitoring scripts and schedules: `docs/web/operations.md`
- Container egress isolation: `docs/web/egress-isolation.md` (replaces the retired control in `docs/web/egress-control-retirement.md`)

---

## Authentication

Besedy uses **allowlist-only authentication** with Better Auth. Users cannot
self-register.

**Why allowlist-only?** Self-registration would expose the app to:

- **Enumeration attacks** -- probing which emails exist
- **Spam accounts** -- cluttering user management
- **Unauthorized discovery** -- accessing catalog content without invitation

### Portal Admission Flow (OAuth)

1. An administrator creates an invitation for the deployment's bound catalog,
   with a required role and optional permission extras. Delegated access managers
   can invite through the existing catalog-scoped endpoint within their role and
   extras limits. Both paths require an existing active `BESEDY_ARCHIVE_ID`.
2. OAuth first signup requires an e-mail address the provider has verified, and
   both a `PENDING` portal admission and a `PENDING` grant for that bound
   catalog. A standalone admission or a grant on another source does not
   authorize signup. The superadmin bootstrap and linking a provider account to
   an existing user also need a verified address.
3. A single transaction conditionally claims the admission, consumes only its
   bound grant, activates the pending user and creates that catalog access with
   the exact authorized role/extras. A competing revoke or claim fails closed;
   partial claims roll back. Other source grants remain untouched.
4. Normal portal entry requires an active bound catalog grant for ordinary users.
   System administrators retain their existing exception; blocked and pending
   accounts cannot enter.

There is one live invitation per canonical email: the existing `PortalAdmission`
row plus at most one bound `PendingCatalogGrant`. Source foreign keys, IDs,
provenance and historical rows stay in place. No membership table, permission
copying or automatic migration is required. Existing unbacked admissions remain
visible to administrators for cancellation, but cannot be claimed or edited.
Their former notes-only and in-place role-assignment paths are retired: revoke
the admission and create a new invitation with explicit catalog access. All
edits to role-backed invitations, including notes, use the same conditional
admission/grant transition and cannot reopen a revoked admission.

Revoking the bound invitation revokes portal admission even if historical grants
exist on other sources. An `ADMIN_DENIED` tombstone can only be reopened by an
explicit authorized administrator invitation. Pending edits cannot reopen any
revoked or claimed invitation, and their grant writes are conditional on the role
and extras authorized before the edit. Reset requires a deleted claimed account
and a consumed grant for the active bound catalog; only that grant is reopened.
Role/extras delegation, protected grants, self-grant restrictions and blocking
remain authoritative.

### Superadmin Bootstrap

Configure `superadmin_email` in `besedy.toml` `[web]` section. That email can
sign in via OAuth without a pending admission and is automatically granted
superadmin status.

---

## Session Management

### Session Strategy

OAuth flows use **database sessions** via the Prisma adapter. Sessions are
stored server-side; the client holds only a signed cookie referencing the
session row.

### Redesign Contract (Target State)

1. Only **ACTIVE + valid session** = authenticated.
2. **PENDING** and **BLOCKED** users are treated as signed-out.
3. API semantics are strict: `401` = unauthenticated, `403` = unauthorized.
4. `/api/archive` is strictly authenticated and checks access to the bound source.

### Session Cookie Verification

Next.js 16 renamed the `middleware` file convention to `proxy`. In this repo,
the auth gate lives in `web/src/proxy.ts`; do not add a new `middleware.ts` or
reintroduce `middleware*` config keys in `web/next.config.ts`.

The proxy does not check cookie signatures itself. It passes the session cookie
to Better Auth (`auth.api.getSession` in `web/src/lib/auth/request-auth.ts`,
called with `disableCookieCache` and `disableRefresh`), which verifies the
cookie against `BETTER_AUTH_SECRET` (or `AUTH_SECRET`) and looks the session up in
the database. A
missing, unsigned, unknown or expired session counts as signed out.

### Session Redirect Loop Incident (2026-02-08)

Production users hit `ERR_TOO_MANY_REDIRECTS` with a repeating
`/auth/signin` <-> `/catalog` cycle.

**Root cause:** Redirect decisions were split between the auth proxy (`src/proxy.ts`)
and server rendering in `src/app/auth/signin/page.tsx`. The sign-in page
performed a server-side redirect to `/catalog` when `getSession()` returned a
user, while the proxy could still treat the same request as unauthenticated and
redirect back to `/auth/signin`. Legacy plain auth cookies from older behavior
conflicted with production secure-cookie expectations.

**Fix:** Keep the auth proxy as the single authority for auth redirects. Remove
server-side redirect from the sign-in page. Treat `__Secure-besedy.session_token`
as authoritative in production. Clear stale auth cookies when legacy/secure
cookies disagree and send the user through a clean sign-in path.

> **WARNING -- Guardrails (do not regress):**
>
> - Do **not** add server-side `redirect()` logic back to `/auth/signin` based
>   on session state.
> - Keep all auth routing decisions in the auth proxy. Do not reintroduce
>   client-side auth truth probing.
> - When changing session cookie semantics, include compatibility cleanup that
>   removes stale cookies.

---

## Route Protection

The auth proxy (`src/proxy.ts`) enforces authentication for pages, except the
public pages listed in its `publicRoutes` (sign-in and the other `/auth/...`
status pages, `/mock-oauth`, `/robots.txt`, `/.well-known/...`) and static
assets. Unauthenticated page requests are redirected to `/auth/signin`, except
admin pages (`/admin/*`), which redirect to `/`.

API routes (`/api/*`) are not authenticated by the proxy. It passes
`/api/health`, `/api/version` and `/api/auth/*` without
further checks. The auth proxy and the two public report handlers rate-limit clients. Every other API mutation gets the
mutation-source check, except bearer-authorized `/api/internal/*` calls and
`POST /api/mcp` while MCP is enabled. `/api/internal/*` is filtered by host
name ([Internal service routes](#internal-service-routes)). Each route handler calls its own guard
and returns 401/403. `tests/unit/api-route-guards.test.ts` fails when a
`route.ts` calls none of the known guards, unless the route is listed there
with a reason: public, delegating to a guarded module, or refusing by hand. A
guard there refuses at least a signed-out caller; what a signed-in caller may
do is checked in each route and is not covered by that test.

### Rate Limiting

| Setting  | Value                                                     |
| -------- | --------------------------------------------------------- |
| Limit    | 30 requests per IP                                        |
| Window   | 60 seconds                                                |
| Scope    | `/api/auth/*` and `/api/csp-report*`, each its own bucket |
| Response | `429 Too Many Requests` with `Retry-After: 60`            |

Rate limiting is bypassed in dev/test environments.

### Security Headers

| Header                      | Value                                      | Purpose                             |
| --------------------------- | ------------------------------------------ | ----------------------------------- |
| `X-Frame-Options`           | `DENY`                                     | Prevent clickjacking                |
| `X-Content-Type-Options`    | `nosniff`                                  | Prevent MIME sniffing               |
| `Referrer-Policy`           | `strict-origin-when-cross-origin`          | Control referrer info               |
| `X-XSS-Protection`          | `1; mode=block`                            | XSS filter (legacy browsers)        |
| `Permissions-Policy`        | `camera=(), microphone=(), geolocation=()` | Disable sensitive APIs              |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains`      | HTTPS enforcement (production only) |

HSTS is enabled only when `APP_ENV=production` (fallback: `NODE_ENV=production`).

CSP is **enforced** (not report-only). script-src uses a per-request nonce:
`script-src 'self' 'nonce-<value>' 'strict-dynamic'` with no `'unsafe-inline'`
(`'unsafe-eval'` is allowed only in development). The nonce is generated per
request in `src/proxy.ts` and applied to Next.js framework scripts via the
`x-nonce` request header. Violations are reported to `/api/csp-report`.

### Path Validation

All file access (audio, transcripts) goes through symlink-aware path validation
to prevent directory traversal. Paths are resolved via `fs.realpathSync()` and
must fall within `BESEDY_BASE_DIR` or any additional directories listed in
`BESEDY_ALLOWED_PATHS`. Non-existent paths are rejected before access.

### Audit Logging

Audit events are stored in `audit_log`. Admins can query logs in `/admin/audit`;
non-superadmins see only their own logs. All auth, access, data, and content
events are tracked. A refused first sign-in is recorded as `LOGIN_FAILED` with
the reason `not_authorized` or `email_not_verified`. See `AuditAction` enum in
`prisma/schema.prisma` for the complete list.

---

## Access Control

Authorization is centralized in `src/lib/policy/*`, `src/lib/access/*`, and
`src/lib/features/*`.

### System roles and catalog roles

System roles (`SUPERADMIN`, `ADMIN`, `USER`) govern portal administration.
Catalog roles are independent, named permission sets on one catalog:

| Catalog role    | Baseline purpose                                              |
| --------------- | ------------------------------------------------------------- |
| `listener`      | Listen to released recordings                                 |
| `reader`        | Listen, read, and search transcripts                          |
| `corrector`     | Reader plus transcript correction                             |
| `host`          | Reader plus transcript correction and access management       |
| `curator`       | Editorial and publication work, including unreleased material |
| `catalog_admin` | Every current and future catalog permission                   |

System admins resolve as catalog administrators for every catalog. A stored
`catalog_admin` role grants the same authority only on its own catalog.

Grants and grant APIs are role-native, and `role` is a required column on
both `catalog_access` and `pending_catalog_grant`; the legacy `access_level`
column was dropped once every grant carried a role. Existing levels were
migrated as follows:

| Legacy level       | Stored role | Migration extra        |
| ------------------ | ----------- | ---------------------- |
| `LISTENER`         | `listener`  | none                   |
| `VIEWER`, `MEMBER` | `reader`    | none                   |
| `EDITOR`           | `curator`   | none                   |
| `OWNER`            | `host`      | `download_transcripts` |

An account may carry curated extra permissions beside its role. Extras are
additive only, so the role remains a lower bound. Unknown names are ignored.

### System-Level Access Matrix

| Feature                       | Superadmin | Admin |           User            |
| ----------------------------- | :--------: | :---: | :-----------------------: |
| Admin panel                   |     Y      |   Y   |             -             |
| Manage users and catalogs     |     Y      |   Y   |             -             |
| Grant or revoke system admin  |     Y      |   -   |             -             |
| Catalog settings              |     Y      |   Y   |     per catalog role      |
| Manage pending catalog access |     Y      |   Y   | `host` or `catalog_admin` |

### Catalog-Level Access Matrix

The baseline matrix below excludes additive extras. `catalog_admin` is a
wildcard; system admins resolve the same way.

| Capability group                                | listener | reader | corrector | host | curator | catalog_admin |
| ----------------------------------------------- | :------: | :----: | :-------: | :--: | :-----: | :-----------: |
| Open catalog and stream audio                   |    Y     |   Y    |     Y     |  Y   |    Y    |       Y       |
| Read and search transcripts                     |    -     |   Y    |     Y     |  Y   |    Y    |       Y       |
| Correct transcripts                             |    -     |   -    |     Y     |  Y   |    Y    |       Y       |
| Publish, republish and unpublish transcripts    |    -     |   -    |     -     |  -   |    Y    |       Y       |
| See unreleased material                         |    -     |   -    |     -     |  -   |    Y    |       Y       |
| Browse recordings list                          |    -     |   -    |     -     |  -   |    Y    |       Y       |
| Edit metadata, lookups, events, and publication |    -     |   -    |     -     |  -   |    Y    |       Y       |
| Manage catalog access                           |    -     |   -    |     -     |  Y   |    -    |       Y       |
| Manage catalog configuration (label)            |    -     |   -    |     -     |  -   |    -    |       Y       |
| See transcript variants and speaker overlay     |    -     |   -    |     -     |  -   |    -    |       Y       |
| Download playable audio and transcripts         |    -     |   -    |     -     |  -   |    Y    |       Y       |
| Download original audio                         |    -     |   -    |     -     |  -   |    -    |       Y       |
| Bulk transcript export                          |    -     |   -    |     -     |  -   |    Y    |       Y       |

Source paths need system authority: `PUT /api/catalogs/:id` refuses a path
change, with an `ACCESS_DENIED` audit entry, unless the caller is a system admin.
A path decides which files the catalog imports and serves, so an ordinary
catalog grant cannot authorize changing it. The settings form disables those
fields for catalog administrators. The API rejects the retired default and
active selection flags; source creation, discovery and deactivation are absent
from the browser API. The explicit operator registration command requires
database credentials and creates only the configured source without changing
an existing row or granting access.
See [ADR 0005](../adr/0005-catalog-permission-model.md#outside-the-catalog-scope).

Catalog administrators may assign the curated extras `browse_recordings`,
`download_audio`, `download_original_audio`,
`download_transcripts`, and `bulk_export_transcripts` to a named account.
Delivery permissions never bypass the corresponding read/visibility gate.

The recordings list is a separate surface from opening one recording through
an event or search result. Offline caching likewise follows
`stream_audio`; it has no separate permission and cannot widen what the source
routes deliver.

**System-wide (not catalog-scoped)**

| Capability                                                                                           | Required role          |
| ---------------------------------------------------------------------------------------------------- | ---------------------- |
| Admin panel, user management, audit log, MCP usage telemetry, transcript backend order, catalog sync | ADMIN                  |
| Grant / revoke admin role                                                                            | SUPERADMIN             |
| Notification preferences, playback progress                                             | any authenticated user |
| Own recording bookmarks (create needs access to the recording; listing hides inaccessible ones)      | any authenticated user |

### Listener role

`listener` is the default role for new pending catalog grants. Listeners can
access the catalog homepage, stream audio, and cache downloaded events for
offline playback, but cannot view transcripts. The catalog is events-first for
listeners; recording detail access follows listener visibility rules.

### Surface Differences

The web UI is not the only read surface, and the surfaces do not agree:

| Surface            | Unreleased events         | Transcript read                              | Release scoping                   |
| ------------------ | ------------------------- | -------------------------------------------- | --------------------------------- |
| Web UI / web API   | `curator` / catalog admin | `reader` and above by permission             | requester's role and extras       |
| MCP                | nobody, including admins  | **every active grant, including `listener`** | uniform listener-visible material |

The MCP listener-transcript decision is deliberate and dated; see
[mcp-server.md](mcp-server.md#design-decision-listener-transcript-access-through-mcp).
"MCP usage" in the system-wide table means the administrative usage-telemetry
page, not permission to connect an MCP client. MCP client access follows portal
status, while catalog-scoped calls follow live catalog grants as described in
that decision. Any change to who may read transcripts has to be considered on
both surfaces; changing the web gate alone intentionally does not alter MCP.

### Access Management Rules

Two permissions are **protected**: `manage_access` and `see_unreleased`. Only a
catalog administrator may assign or modify a grant carrying either. The test is
on the grant's permissions rather than its role name, so a role added later is
classified without updating a name list.

A `host` can create, update, revoke, and restore `listener`, `reader`, and
`corrector` grants, including pending grants. A host cannot manage `host`,
`curator`, or `catalog_admin`, and cannot assign extras. A catalog administrator
can manage every role and the curated extras. Revocation is the narrow
exception: a host may revoke an ordinary role carrying administrator-assigned
extras, but cannot edit or restore it.

Nobody can change their own catalog grant, including administrators. Updates
and restores apply the same assignability test to both the old and new grant;
revocation separately protects the old role while allowing extras to be cut
off with it.

**Why the two permissions are protected:** `manage_access` prevents privilege
escalation chains — an account that grants could otherwise mint another account
that grants, propagating without admin oversight. `see_unreleased` keeps sight
of unreleased material an administrative decision rather than something an
account can pass on.

**Why nobody changes their own access:** a role is conferred rather than taken.
Administrators are included, which also preserves the older guard against an
account revoking itself out of a catalog.

### Delivery and Background Jobs Are Scoped Like Reading

**Bulk transcript export** exported every recording in the catalog. It now
exports what the requester could have opened one recording at a time, using the
same per-recording visibility as the single-transcript route. An administrator
is unscoped and still gets everything.

The service secret identifies our own services. It authenticates the
web-to-jobs client, the jobs API and the worker-to-web callbacks for ingestion and correction indexing. The public
routes still authorize the requesting account before submitting a job.

### The Transcript Publication Gate Is Not an Authorization Decision

For a recording **in correction scope** — one with a live correction
workspace, or the current primary recording of an event; a workspace latches
the gate, so demoting the recording later does not lift it (ADR 0006) —
`read_transcripts` no longer means "read the machine transcript". It means read the published corrected one, and
before the first publication the reader sees correction progress instead of
text. `see_unreleased` does not bypass this: it widens which events and
recordings exist for an actor, not which transcripts are fit to be read.
Recordings outside correction scope keep the search backend's machine
transcript (`RAG_BACKEND_KEY`, the one default every consumer reads) for
reading and download.

Four consumers resolve text deliberately differently, and the machine fallback
that search and MCP require must never become a fallback for the reading page:

| Consumer                     | Resolves                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------ |
| Reader and ordinary download | The current publication; with none, no transcript text                   |
| Search and MCP               | The current publication, otherwise the search backend's machine transcript; unpublishing waits for index confirmation |
| Correction surface           | The live workspace of a recording in correction scope, which `correct_transcripts` opens; starting one requires a primary recording |
| Privileged original access   | The search backend's machine transcript, or the frozen source once correction started |

Two explicit permissions are exceptions to the reading gate, and neither is a
consequence of seeing unreleased material. `see_transcript_variants` inspects
machine variants, including before publication. `download_original_transcript`
delivers the machine text underneath, and asking for it never starts or changes
a correction workspace.

Archiving a mis-started workspace so a new one can be started, and reconciling or
rolling back a publication that crashed mid-activation, require
`manage_catalog_config`. Ordinary Unpublish requires `publish_transcript` and
takes corrected text off the reading surfaces and out of search together. The
reader withholds text at once; search returns to machine text through a durable
index-sync operation. A publisher may retry an interrupted Unpublish, including
when both stored publication pointers are already clear. There is no separate
administrative withdrawal-from-search action.

Archiving refuses a workspace that still backs a publication or has an
unpublish operation awaiting index confirmation. It must not silently perform
either action. New publication also waits for unpublishing to finish, and
republishing unchanged text renders and indexes a new immutable snapshot.

`publish_transcript` grants no adjudication. The server rechecks every span
when publication starts: two distinct approvals on its current revision and no
current disapproval. A publisher cannot carry a disputed or unfinished span
past that gate, and being one of the two approvers is not a third review.

See [ADR 0006](../adr/0006-transcript-correction.md).

### File Delivery Is One Permission Per Thing Delivered

There is no general "may download". Which file is leaving decides which
permission, so an account given transcripts does not thereby get audio, and
neither of them gets the whole corpus in one request.

| Permission                     | Covers                                        | Who                                            |
| ------------------------------ | --------------------------------------------- | ---------------------------------------------- |
| `download_audio`               | The playable file                             | `curator`, `catalog_admin`, or a named account |
| `download_original_audio`      | The master                                    | `catalog_admin` only — no role carries it      |
| `download_transcripts`         | One transcript the account can already read   | `curator`, `catalog_admin`, or a named account |
| `download_original_transcript` | The machine text under a corrected transcript | `curator`, `catalog_admin` — role only, not a grantable extra |
| `bulk_export_transcripts`      | The whole catalog as data                     | `curator`, `catalog_admin`                     |

Each is never broader than reading: they decide whether an account may take out
what it can already open, not what it may open. The transcript ones therefore
also require `read_transcripts`.

`download_original_transcript` is gated but serves nothing yet. There are no
corrections, so there is no machine text underneath a corrected transcript; the
permission exists so the correction work has one to hang the variant on rather
than inventing it then.

**This is a stance about what the product is, not a control boundary.** Besedy
is used by listening and reading inside it; taking files out serves specific,
occasional purposes. Two things follow, both deliberate and recorded in
[ADR 0005](../adr/0005-catalog-permission-model.md):

- The audio route returns the whole file to anyone who may play it, so
  `download_audio` decides whether the interface offers a download, not whether
  the bytes are reachable. `download_original_audio` is different: it gates the
  path, on every request rather than only on a forced download, because serving
  the master inline would deliver the same bytes.
- Offline caching needs no permission of its own. It writes audio to the
  viewer's device, but it delivers the same listening `stream_audio` already
  describes. A transcript is different: the Downloads bundle persists readable
  text, so it is included only for an account with `download_transcripts`.

### Browsing Recordings Is a Surface, Not Catalog Access

`browse_recordings` covers the recordings list. `/api/catalogs/:id/recordings`
and its `filter-options` refuse without it, the tab switcher appears only
when both surfaces are available, and a `?tab=recordings` deep link asks the
same permission rather than asking about the switcher.

**Only the list.** A single recording stays reachable: the events surface
renders the recording page inside itself for an event's recordings, search
results link straight to a recording at a timestamp. Those
answer to `canAccessRecording`, `stream_audio` and `read_transcripts` as before.
What the permission decides is whether the whole catalog is browsable as a list
of recordings, which is the editorial view of the catalog rather than the way it
is listened to.

Of the roles, only `curator` and `catalog_admin` carry it, so the catalog is
events-only for everyone else. That is a real change for one account, named and
accepted in [ADR 0005](../adr/0005-catalog-permission-model.md).

### Machine-Output Views Are Administrative

Two permissions sit with the catalog administrator alone, and with no other
role.

`see_transcript_variants` covers the fact that more than one machine transcript
exists. Without it, `GET /api/catalogs/:id/recordings/:hash/transcript` lists only
the default backend and refuses to serve any other, and the picker and variant
counts are not rendered.

`see_speakers` covers the diarization overlay. Without it,
`GET …/transcript/speakers` reports no backends, the `speaker` on each
transcript segment is dropped from the response, and the toggle, the overlay and
the detected-speaker count are not rendered.

Both are about unevaluated model output rather than about release state, so
neither reaches unreleased material and neither is a substitute for
`see_unreleased`. Both are candidates to open later — diarization once speaker
attribution becomes a phase of correction.

### CatalogAccess Retention for Blocked Users

When a user is blocked, their `CatalogAccess` records are **retained**. Access
is denied at runtime via user status checks. This allows easy restoration of
previous access when unblocking.

### Capability Helpers

Prefer the typed capability layer over older ad hoc permission helpers:

| Helper                         | Scope                                 |
| ------------------------------ | ------------------------------------- |
| `getPortalCapability()`        | Portal admission and top-level access |
| `getAdminCapability()`         | Admin surfaces                        |
| `getCatalogCapability()`       | Catalog-scoped access                 |
| `getRecordingCapability()`     | Recording-scoped access               |
| `requireCatalogEventsAccess()` | Event visibility and edit checks      |

`src/lib/auth/permissions.ts` contains only the authentication guard and shared
error type. Authorization uses the capability layer above. Audit reads require
the current versioned metadata envelope and matching canonical columns; content
expansion requires recorded source provenance.

### DTO Boundary Rules

Access control also governs what leaves a route, not just who may call it:

- Viewer- and member-facing routes must return **sanitized DTOs**, never raw
  Prisma rows or CSV-derived source records. `CatalogEntryResponse` is the
  baseline viewer-facing recording DTO.
- Viewer/member DTOs **must not expose path-bearing or source-only fields**
  (filesystem paths, source records). Those fields may appear **only** in
  explicitly edit-oriented DTOs and routes, behind an edit-capability check.
- **Aggregates must match visibility.** User-visible counts, filter options, and
  similar metadata must be derived from the same visibility-scoped dataset as
  the visible rows — listener-inaccessible rows must never contribute to
  user-visible counts or filter options.
- **Admin/access surfaces default to active grants only.** Revoked grants may
  appear only in explicit history or restore workflows.
- New routes should depend on typed capability objects rather than recomputing
  access from several helper layers. Where `403`-vs-`404` ordering matters, keep
  that ordering explicit in the route while still using the canonical capability
  source.

### Workflow Invariants vs Authorization

Some checks are **domain/workflow invariants** ("is the resource state valid for
this action?"), not authorization ("may this actor do it?"). Keep them separate
from the policy layer — they hold regardless of who acts:

- An event may be **released only when it has exactly one primary recording**.
- A released event **cannot lose its only primary recording**. When a primary
  recording leaves the catalog (web removal or catalog sync), the event's next
  playable recording becomes primary; with none left, the event is unreleased
  but kept (`replaceLostPrimaryRecording`).
- An **incomplete recording cannot be published**.
- A recording in a **released event cannot be unpublished**.

Listener visibility depends on both: a listener may view a recording only when
it is actionable and published, and may view an event only when the event is
released and its primary recording is actionable and published.

---

## Deployment Security

### Deployment Context

| Aspect      | Value                                                             |
| ----------- | ----------------------------------------------------------------- |
| Environment | Single host running Docker Compose                                |
| Network     | Cloudflare Tunnel (outbound-only, no inbound ports)               |
| TLS         | Cloudflare terminates TLS, provides DDoS protection               |
| Goal        | Reasonable security, minimal blast radius on container compromise |

When this guide references `.env.prod`, read that as the resolved production
env file (`BESEDY_WEB_ENV_PROD` or `~/.config/lukleh/besedy/web.env.prod`).

### Container Hardening Checklist

| Control                                                  | Status | Source                                                                    |
| -------------------------------------------------------- | :----: | ------------------------------------------------------------------------- |
| Non-root user (UID 1001)                                 |  Done  | `Dockerfile`                                                              |
| Read-only data mount (`:ro`)                             |  Done  | `docker-compose.secure.yml`                                               |
| Localhost-only port (`127.0.0.1:3000`)                   |  Done  | `docker-compose.secure.yml`                                               |
| DB user split (`besedy_migrator` DDL / `besedy_app` DML) |  Done  | Host-only migrator, container app user                                    |
| Read-only container filesystem + tmpfs                   |  Done  | `docker-compose.secure.yml`                                               |
| `cap_drop: ALL`                                          |  Done  | `docker-compose.secure.yml`                                               |
| `no-new-privileges: true`                                |  Done  | `docker-compose.secure.yml`                                               |
| Resource limits (2 CPU, 1 GB RAM)                        |  Done  | `docker-compose.secure.yml`                                               |
| Syslog logging                                           |  Done  | Docker logs to host syslog                                                |
| LAN egress isolation                                     |  Done  | nftables policy on `br-bsdy*` bridges; see [egress-isolation.md](egress-isolation.md) |
| Cloudflare Tunnel (outbound-only)                        |  Done  | No listening port to attack                                               |

### Container Escape Vectors

| Vector                    | Risk     | Mitigation                                                                                |
| ------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| Kernel exploit            | Low      | Alpine is minimal but not hardened                                                        |
| Docker socket             | None     | Not mounted                                                                               |
| Host filesystem           | None     | Only `/data` (read-only), container FS read-only                                          |
| Privilege escalation      | Very Low | UID 1001, all caps dropped, no-new-privileges                                             |
| Network pivot to LAN      | Low      | New connections to host, LAN, tailnet dropped; see [egress-isolation.md](egress-isolation.md) |
| Network pivot to Internet | Medium   | Internet allowed for OAuth                                                                |

### Blast Radius: Web Container Compromised

**What an attacker CAN do:**

| Access                  | Detail                                          |
| ----------------------- | ----------------------------------------------- |
| Read audio/transcripts  | `/data` mounted read-only                       |
| Full DB read/write      | Via `DATABASE_URL` env var                      |
| Network to DB container | Docker network                                  |
| Reach other containers  | Same Docker networks only (db, jobs API, ColBERT) |
| Exfiltrate data         | Outbound internet (required for OAuth)          |
| Delete audit logs       | Via database access                             |

**What an attacker CANNOT do:**

| Blocked                              | Why                                 |
| ------------------------------------ | ----------------------------------- |
| Write to audio files                 | Read-only mount                     |
| Access host filesystem               | No host mounts beyond `/data`       |
| Access other containers' filesystems | No shared volumes, no Docker socket |
| Escape to host                       | No privileged mode, no capabilities |
| Access cloudflared credentials       | Stored on host, not in container    |

### Lateral Movement Summary

| Path               | Method                                                    | Risk           |
| ------------------ | --------------------------------------------------------- | -------------- |
| web -> db          | `DATABASE_URL` env var                                    | High (full DB) |
| web -> backup      | None (no shared creds)                                    | Low            |
| web -> host        | Dropped by the egress policy                              | Low            |
| web -> cloudflared | Runs on host                                              | Low            |
| web -> LAN         | Dropped by the egress policy                              | Low            |
| web -> Internet    | Outbound TCP/HTTP                                         | Medium (OAuth) |

### Cloudflare Origin Protection

The Cloudflare Tunnel architecture eliminates the three main origin-bypass
attacks (shared certificate bypass, IP range allowlist abuse, direct origin
access). The tunnel is outbound-only -- there is no listening port, no inbound
firewall rules, and the origin IP is behind NAT. This is stronger than
traditional Cloudflare proxy setups where you expose a port and allowlist
Cloudflare IPs.

Optional defense-in-depth: verify `cf-ray` header in middleware to reject
requests not arriving via Cloudflare. Note: an attacker with their own
Cloudflare account could still set this header, so this is not a complete
solution. For edge MFA, consider Cloudflare Access (Zero Trust).

### ColBERT Is Reachable Only Through Besedy

The ColBERT search sidecar (`besedy-colbert`, `rag-services/docker-compose.yml`)
answers without authentication and takes the index directory from the caller,
so it is not exposed beyond Besedy:

- Its host port binds to `127.0.0.1:8192` (`COLBERT_HOST_BIND` and
  `COLBERT_HOST_PORT` change it) for the host CLI and `run-pipeline`.
- Web containers reach it over `besedy-internal` at
  `http://besedy-colbert:8192/query` and apply catalog ACLs to every result.
- Searching from outside Besedy goes through the MCP server
  (`find_transcript_mentions`), which authenticates the caller and applies the
  same ACLs.
- Its own egress is restricted like every other Besedy container.

Residual risk: every container on `besedy-internal` (dev and test web, the
jobs runtimes) can query it directly, bypassing ACLs.

### LAN Egress Isolation

Containers on Besedy networks cannot open connections to the host, the LAN,
the tailnet, or link-local addresses, and have no IPv6; internet access stays
open. The policy is a single nftables table matched on the `br-bsdy*` bridge
names every Besedy network is created with. See
[Container Egress Isolation](egress-isolation.md) for the design, installation,
verification (`just egress-check`), and residual risks, and
[Docker LAN Egress Control Retirement](egress-control-retirement.md) for the
control it replaces.

### Input Validation

- **Zod schemas** validate all API inputs (`schemas.ts`)
- **Path validation** prevents directory traversal (`path-validation.ts`)
- **Prisma ORM** prevents SQL injection via parameterized queries
- **Hash validation** enforces SHA-256 format (`HashSchema`)

### Secrets Management

All secrets (`AUTH_SECRET`, `DATABASE_URL`, OAuth client secrets) are stored as
environment variables in `.env.prod`. This means they are visible inside the
container. For a home deployment this is acceptable; production-grade
alternatives include Docker secrets (Swarm) or an external secret manager.
Rotate all secrets after any suspected compromise.

### Monitoring and Detection

| Capability                       | Status                                           |
| -------------------------------- | ------------------------------------------------ |
| Audit logging to DB              | Done                                             |
| Docker logs to host syslog       | Done                                             |
| Daily anomaly check + email      | Done (`web/scripts/audit-check.sh`)              |
| Weekly activity report           | Done (`web/scripts/weekly-report.sh`)            |
| Daily host backup coverage check | Done (`web/scripts/host-backup-health-check.sh`) |
| Monthly security update check    | Done (`web/scripts/security-update-check.sh`)    |
| Real-time alerting               | Open (webhook integration not yet wired)         |

For monitoring scripts, schedules, and the update workflow, see
`docs/web/operations.md`.

### Internal service routes

`/api/internal/*` is called by the ingest worker, which reaches web on
loopback, and by the jobs API, which reaches it by its container name. The
proxy (`web/src/proxy.ts`) filters these routes by the request's `Host`: it
answers only for `localhost`, `127.0.0.1`, `[::1]` and the web container's
name (`besedy-<instance>-web`). Under any other host, including every public
hostname, the answer is the same JSON 404 as an unknown API route, even with
the right secret. Nothing is configured per deployment.

This is a hostname filter, not proof of where a request came from. It holds
because the tunnel forwards public requests under their public hostname; do
not set `httpHostHeader` for the web origin in the tunnel config. Every
internal handler still requires the bearer secret. A client that runs
elsewhere, such as `catalog training-export` from another machine, has to run
on the web host.

To check a deployment, send
`POST https://<public hostname>/api/internal/ingest/example/complete`: it must
answer 404 with the JSON body of an unknown API route. The same request to
`http://127.0.0.1:3000` on the host must answer 401 or 403, which shows the
route is still there for its callers.
