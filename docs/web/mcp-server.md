# Besedy MCP Server

> Status: authenticated read surface implemented
>
> Last updated: 2026-11-07

This document covers the design of the MCP server: scope, architecture,
authentication, access rules, catalog binding, telemetry, testing, and the
change checklist. The per-tool contract lives in [mcp-tools.md](mcp-tools.md).
Deferred work is tracked in [mcp-follow-ups.md](mcp-follow-ups.md). Client
setup instructions live in the [repository README](../../README.md#ai-agent-access-mcp).

## Purpose and scope

Besedy exposes a remote, read-only Model Context Protocol (MCP) server from the
web service. It lets an authenticated AI client discover events in the deployment’s single catalog,
read event/recording metadata and transcripts, and use Besedy transcript search.

The first version deliberately does **not** expose audio bytes, storage paths,
mutations, administrative operations, or background-job controls.

The implementation uses the stable `@modelcontextprotocol/server` **2.x** SDK
and the MCP 2026-07-28 protocol. Do not replace it with the legacy
`@modelcontextprotocol/sdk` package or the v1 compatibility server.

## Architectural rule: shared visibility, surface-specific capabilities

Web pages, web API routes, and MCP tools share the canonical listener visibility
rules in `web/src/lib/policy` and `web/src/lib/catalog-events`: released events
and published, actionable recordings. Web roles continue to determine web
capabilities. MCP applies a separate, uniform read capability after catalog
membership is established, adding transcript reads and search without widening
listener visibility.

The boundary is:

```text
authenticated user
       |
       v
canonical actor + catalog/event/recording policy
       |
       v
shared event/recording/transcript/search read services
       |
       +---- web UI and web API serializers
       |
       +---- MCP tool discovery and agent-oriented serializers
```

Tests must exercise the canonical listener visibility and assert representative
web and MCP behavior against it. Documentation describes the policy, but the
policy code is authoritative.

## Reference pattern for MCP tools

`who_am_i` is the smallest reference implementation for how an MCP tool should
combine authentication, current state, shared web policy, and response
serialization:

1. **Refresh authorization for every request.** The MCP route validates the
   token subject, OAuth client, resource, current consent, and current portal
   access. For consented clients, effective scopes are the intersection of the
   token claims and live consent, so an old token cannot preserve a scope the
   user has revoked. Current portal access is required for every client.
2. **Use the bound catalog membership.** `getMcpAccessProfile` resolves
   `requireArchive()` and checks the actor's active grant for that exact source.
   Existing system-admin authority still reaches that catalog. No preference,
   catalog enumeration or default-selection fallback participates.
3. **Keep identity data separate from authorization.** `getMcpIdentity` loads
   only account and OAuth-client display data. `who_am_i` takes catalog access
   from the access profile rather than treating identity fields as
   permission facts.
4. **Gate catalog access and returned fields.** Every active account receives every
   tool, but each invocation must still authorize the bound catalog and apply
   listener visibility. Response serialization must also enforce OAuth scopes:
   `profile` controls the account name, while `email` controls the email field.
   The one tool that returns the user's private data, `list_bookmarks`, is
   registered only when the client holds `besedy:bookmarks`.
   Expose only fields an agent needs for the documented workflow; internal
   flags, roles, and index bookkeeping stay out of tool results.
5. **Share one policy snapshot inside the tool request.** The transport is
   stateless, so the next HTTP request rebuilds current policy state. Within a
   request, `BesedyMcpRequestContext` carries the client, effective scopes, and
   access profile into the server; the user comes from that profile rather than
   a second field that could disagree. Handlers reuse the profile instead of
   fetching or reconstructing the same authorization facts.
6. **Fail without leaking protected data.** Expected races and revocations use
   structured tool errors. For example, if the authenticated account disappears
   before `who_am_i` loads its display data, the tool returns
   `identity_unavailable` and no partial identity.

New tools should follow the same division: the route establishes live OAuth and
portal authorization, the access profile limits catalog membership, shared read
services apply listener visibility, and the MCP handler shapes the agent-facing
result. Tests should cover discovery, direct invocation, scope-gated fields, a
denied catalog or hidden resource, and the tool's structured failure paths.

Each tool lives in its own registrar module under
`web/src/lib/mcp/tools/`. `server.ts` only creates the server and registers the
uniform tool set. Shared catalog binding and structured success/error
handling live in `tools/shared.ts` so tools cannot drift into different
not-found or retry semantics.
Keep tool-specific schemas, defaults, service calls, and response rendering in
the tool's module; do not move policy derivation or raw database authorization
queries there.

## Authentication and transport

- Endpoint: `POST /api/mcp` over HTTPS in production. Authenticated and
  unauthenticated `GET /api/mcp` requests pass through the same OAuth guard so
  legacy clients can discover the protected-resource metadata from its bearer
  challenge; the stateless MCP handler still rejects authenticated GET serving.
- Authentication: OAuth 2.1 authorization through the existing Better Auth
  installation. A client authorization ultimately uses the same Google sign-in,
  Besedy admission, user status, and session rules as the web application.
- MCP account admission is a strict subset of Besedy portal admission. A person whose email is not on
  the preallowed users list cannot create a Besedy account or session through the
  MCP authorization flow and therefore cannot authorize an MCP client. The
  configured superadmin bootstrap account is the same explicit exception used by
  the web application.
- A pending admission is marked `CLAIMED` when the user first signs in. After
  that claim, every MCP request checks the user's current Besedy portal status,
  and every tool invocation checks current catalog grants and resource policy.
  Blocking a user from Besedy therefore also blocks MCP access; an old OAuth
  token does not bypass that check.
- Tokens: short-lived, audience-bound JWT access tokens validated by the MCP
  endpoint. The authorization server stores a hash of every issued MCP access
  token, links it to its refresh family, and requires that live row on every MCP
  request. Explicit token revocation and refresh-family invalidation therefore
  take effect immediately rather than waiting for JWT expiry. Access tokens
  issued before this stored-token enforcement was deployed have no registry row
  and receive an `invalid_token` challenge; clients must refresh or reconnect
  once during the rollout.
- Deleting an OAuth consent also revokes every refresh token for that user and
  client, so authorizing the client again cannot revive an older connection.
  Database triggers enforce this: a refresh token row cannot be created without
  its matching consent, and deleting the consent deletes the family, under a
  per-family lock so a consent deletion cannot interleave with an in-flight
  refresh.
- Refresh grants for the same refresh token are serialized with a PostgreSQL
  advisory lock in `web/src/lib/mcp/refresh-token-lock.ts`. This is deliberate
  and load-bearing: some clients, Codex among them, issue several refreshes for
  one credential at startup, and Better Auth's rotation replay is not atomic
  for simultaneous requests, so without the lock the second request fails with
  `invalid_grant` before the replay response exists. The smoke suite fires two
  concurrent refreshes to keep this covered. Do not remove the lock to simplify.
- OAuth client registration supports both mechanisms needed by remote clients:
  Client ID Metadata Documents (CIMD) for MCP 2026-07-28 clients such as Codex,
  Claude Code, and Claude connectors, and RFC 7591 Dynamic Client Registration
  (DCR) as a compatibility fallback for clients such as Mistral's connector.
  Both are discovery-driven; users do not create or paste Besedy API keys. A
  client may list grants Besedy does not issue (Claude's CIMD document lists
  `urn:ietf:params:oauth:grant-type:jwt-bearer`). Registration needs only one
  shared grant: DCR drops the others, while a CIMD client is stored with its
  full list and the token endpoint refuses any grant Besedy does not support.
  Adding a grant handler therefore opens it to every stored client that
  already lists it. `tests/unit/cimd-claude-ai.test.ts` keeps Claude's
  document accepted.
- DCR registration is open because an MCP client must register before a user is
  signed in. Registration creates only an OAuth application identity and grants
  no Besedy access. Public clients must use S256 PKCE, redirect URIs are matched
  exactly, the client remains limited to configured scopes and the canonical
  MCP resource, the user must still sign in and consent, and the existing auth
  endpoint rate limit applies. Redirect URIs are exact after the supported
  loopback-host normalization required by compatible native clients.
- Consent and sign-in pages show the client name and exact client ID. HTTPS
  Client ID Metadata Documents also show their metadata origin; dynamically
  registered clients are explicitly labeled as lacking a verified web origin.
- Co-located Docker deployments validate JWT signatures through the
  process-local `BESEDY_MCP_JWKS_URL` (default
  `http://127.0.0.1:3000/api/auth/jwks`). The token issuer and audience remain
  the public `AUTH_URL` and MCP resource URL. A non-container deployment may
  omit this variable and use the public JWKS URL.
- Discovery: OAuth authorization-server and protected-resource metadata are
  published for remote MCP clients.
- Transport: stateless Streamable HTTP using MCP 2026-07-28, with the SDK's
  built-in stateless serving for supported 2025-era clients. Both use the same
  authenticated server factory and current Besedy tool/data contracts. No
  sessions are created; authenticated GET and DELETE requests return 405.
- Every tool call resolves the current user and current grants again. A token
  never freezes catalog permissions for its lifetime.
- Production enablement is explicit: set `BESEDY_MCP_ENABLED=true` only with a
  canonical HTTPS `AUTH_URL`. MCP defaults to disabled in production and
  enabled in development. Disabled deployments return 404 from MCP and its
  discovery/login/consent routes and do not install the OAuth-provider plugins.
- After OAuth validation, the endpoint applies per-process authenticated-global,
  OAuth-client, and user rate limits. Anonymous traffic does not consume those
  authenticated buckets. Deployment-level anonymous/IP limiting is still
  recommended, as is distributed limiting for multi-instance installations.

`PENDING`, `BLOCKED`, deleted, or otherwise inactive users cannot use MCP even
if they previously obtained a token. Revoked catalog grants stop authorizing
catalog data on the next call. Web access levels and web UI behavior are not
changed by the MCP policy.

### Remote client setup

With the production `AUTH_URL` set to `https://besedy.org`, the public
Streamable HTTP endpoint is `https://besedy.org/api/mcp`. Clients discover the
OAuth endpoints and choose CIMD or DCR automatically. The per-client commands
for Codex, Claude Code, and Claude connectors are kept in one place, the
[repository README](../../README.md#ai-agent-access-mcp), so they do not drift. In every
client, the browser flow signs the user into Besedy through Google and displays
the Besedy MCP consent screen. No bearer token or Google credential is pasted
into the client configuration.

## Access matrix

The table is the intended MCP read surface for an active user with membership
in the configured catalog. System `admin`/`superadmin` authority reaches that
catalog without a membership row; it does not select another source. Every
active account receives the corpus tools (`list_bookmarks` additionally needs
its OAuth scope), while membership determines whether content can be read.

| Relationship to bound catalog | List/get event | See unreleased event | Get recording metadata | Get transcript | Search transcripts |
| --- | --- | --- | --- | --- | --- |
| No active membership | No | No | No | No | No |
| `listener`, `reader`, `corrector`, `host`, `curator`, `catalog_admin` | Released/ready only | No | Published/ready only | Published/ready recordings | Released events with published/ready recordings |
| System admin / superadmin | Released/ready only | No | Published/ready only | Published/ready recordings | Released events with published/ready recordings |

For every role, an event is visible only when all of these are true:

1. the event is released;
2. its primary recording is actionable/ready; and
3. its primary recording is published.

Role-visible attached recordings are likewise restricted to actionable,
published recordings. Direct recording metadata and transcript reads also
require a link to at least one role-visible released event.

MCP applies this visibility uniformly to every catalog role, including
`curator` and `catalog_admin`. Those two roles hold `see_unreleased` for the
web application ([ADR 0005](../adr/0005-catalog-permission-model.md)), but MCP
reads never consult `see_unreleased`, or any other per-catalog permission, at
all. Every MCP call — including `search_transcripts` and
`find_transcript_mentions` — resolves visibility against a fixed internal
grant equivalent to the `listener` role (`MCP_VISIBILITY_GRANT` in
`web/src/lib/mcp/read-service.ts`), never against the caller's real role or
permissions. `getMcpAccessProfile` and `BesedyMcpRequestContext` carry only
the bound catalog's ID and label, or no access; no per-catalog role or permission
ever reaches the MCP layer, so no tool has the information to differentiate a
`catalog_admin` from a `listener` even in principle.

[ADR 0005](../adr/0005-catalog-permission-model.md) describes catalog search
as scoped alike by `see_unreleased` on the web and through MCP ("in the web
application and through MCP alike. There is no special rule"). The current
MCP search implementation has not been updated to match that description: an
unreleased event's transcripts remain unsearchable through MCP for every
role, `catalog_admin` included. Treat this matrix, not that ADR section, as
authoritative for what MCP currently does.

Portal status is evaluated before catalog role. Unauthenticated, `PENDING`, and
`BLOCKED` users receive no protected MCP tools or data. An active user with no
catalog membership receives the corpus tools but `who_am_i` reports no catalog
access and every content read returns `not_found`.

### Design decision: listener transcript access through MCP

A `listener` grant cannot open transcript text or transcript search in the web
UI, yet the same grant can read and search transcripts through MCP. This is a
deliberate decision, not an oversight, and it was confirmed on 2026-09-02.

The reasoning is about the mode of access, not about how much text can be
retrieved. The web transcript view hands a person the full text of a recording
to read like a book. Through MCP, the transcript is background knowledge that
an agent draws on while answering the user's own questions about Besedy. The
decision does not rest on bounded disclosure: `get_transcript` in full mode
returns a complete transcript up to the response ceiling, page mode walks a
longer one to the end, and an agent asked for the whole text can hand it over.
A listener's agent can therefore retrieve any released, published transcript in
full through MCP. What still applies without exception is listener visibility:
released events and published, actionable recordings only, with no widening for
any other catalog role, including `curator` and `catalog_admin` (see the
access matrix above).

Consequences to keep in mind when changing either surface:

- MCP transcript access is not a strict subset of web transcript access, and it
  is not bounded to excerpts. Do not "fix" the web denial by pointing at MCP or
  vice versa, and do not describe MCP access as excerpt-only.
- If a catalog ever needs transcripts withheld from the `listener` role on both
  surfaces, that is a new MCP capability rule, not a listener-visibility change.
- The optional web permission gate `canViewCatalogTranscripts` (backed by
  `read_transcripts`) is intentionally not consulted by MCP reads. Tests that
  assert listener transcript access through MCP are asserting this decision,
  not a bug.

## Tool discovery and per-call authorization

Every active user receives all corpus tools. Tool discovery does not authorize
an invocation: every content call checks the catalog access profile rebuilt
for the authenticated HTTP request. Inactive membership uses not-found semantics;
material reads still apply listener visibility independently.

### Design decision: bookmarks behind their own scope

`list_bookmarks` exposes the user's own bookmarks and the comments on them.
Those comments are private notes, not corpus data, so a client sees the tool
only when the user granted it the `besedy:bookmarks` scope, which the consent
screen describes separately. `besedy:read` alone never returns them. Besedy
advertises the scope with the others, so clients that request every advertised
scope ask for it; a connection authorized before the scope existed has to be
authorized again to get it.

Bookmarks are stored without an access check and are filtered when read. MCP
filters them through the same uniform listener visibility as every other tool,
not through the user's web grant, so a curator's bookmark on an unreleased
recording stays hidden from MCP even though the bookmarks page shows it. The
tool is read-only; agents cannot create or change bookmarks.

`who_am_i` reports the bound catalog (`id` and nullable `label`) only when
this actor may access it. No default, catalog list or selection state is exposed.
Its response retains the existing `authorization.archive` property name for
that catalog.

## Tool reference

The per-tool contract, including arguments, result shapes, rendered text,
examples, and error codes, lives in [mcp-tools.md](mcp-tools.md). The code is
authoritative: input schemas sit in each registrar under
`web/src/lib/mcp/tools/`, output schemas in
`web/src/lib/mcp/tools/output-schemas.ts`, and both are advertised live through
`tools/list`. Change the code, the tool reference, and the tests in the same
pull request.

## One explicit catalog

All content tools use `requireArchive()` through their request access profile.
The deployment must configure `BESEDY_ARCHIVE_ID`; a missing or invalid binding
fails rather than selecting a preference, default or newest source. Clients do
not pass `catalogId`, and `list_catalogs` is removed. Tool input schemas reject
unknown properties, so retired selection arguments do not silently choose the
catalog. Clients must refresh their tool schemas after this contract change.

Result `catalogId` fields and opaque cursors retain the existing pipeline source
identity. Cursor validation still rejects another source's cursor. Callable
`transcriptRequest` and transcript continuation objects omit `catalogId`, while
citations retain exact source and recording hash URLs.

## Error and data rules

- Use not-found semantics when revealing the existence of an inaccessible
  event or recording would leak information.
- Do not include transcript content in logs, metrics, OAuth claims, or errors.
- Enforce server-side result limits even when a client supplies a larger value.
- Search results must pass the same catalog-membership and listener-visibility
  policy as direct reads.
- MCP code calls reusable application services; it must not call Besedy's own
  HTTP routes or duplicate their queries.

## Usage telemetry

Every authenticated tool handler is registered through the shared tracked-tool
wrapper. It writes one `mcp_tool_invocation` row with the user, OAuth client,
tool, resolved catalog where applicable, outcome, duration, and returned
transcript character count. The admin view at `/admin/mcp` shows
these calls by time, tool, user, client, and catalog. The weekly operator email
contains the same high-level MCP activity summary.

Raw invocations are retained for 180 days by
`mcp-usage-retention.sh`. Before deletion they are merged into daily aggregate
rows. The aggregates are retained for 400 days, keeping the 12-month dashboard
complete while bounding actor and tool usage data retention. The immutable actor
ID is retained in both raw and aggregate rows, while the optional live `User`
relation may be cleared by account deletion.

Telemetry must never contain bearer or refresh tokens, raw search queries,
transcript text, complete tool arguments, or response content. Search usage
records no query or filter details; transcript reads record only returned
character counts. MCP request denials are also mirrored into `audit_log` as
security events with `resource = 'mcp'`. A telemetry-write failure is logged but
must not change the MCP tool result.

## Change checklist for access

An MCP access change is incomplete until all of these are true:

1. preserve active-account enforcement at the OAuth boundary;
2. preserve live catalog membership during profile construction and invocation;
3. preserve listener visibility for events, recordings, transcripts, and search;
4. verify every active account receives the complete tool list;
5. update this descriptive matrix; and
6. run type checks and the web/MCP authorization suites without changing web
   access-level behavior.

## Testing

Unit tests under `web/tests/unit/mcp-*.test.ts` cover the route, authorization,
access profile, read service, tool registration, telemetry, and the stored
access-token registry. They mock Prisma and the read services, so they prove
wiring and serialization rather than database behavior.

The end-to-end contract is exercised by the isolated Docker smoke suite:

```bash
just mcp-smoke
```

It runs the MCP server against the disposable test database and mock OAuth
provider, never production, and contains two tests.

The first signs in as the seeded catalog host through the mock OAuth UI,
accepts the MCP consent screen, exchanges an authorization code with PKCE,
validates the audience-bound JWT, exercises stored-token issue and revocation,
sends MCP 2026-07-28 `tools/list`, and calls every corpus tool. It verifies
configured catalog binding, uniform MCP tool availability, listener-scoped
metadata reads, complete transcript retrieval, exact result key sets, and a
grounded RAG result from the test stack's deterministic ColBERT mock. Catalog-scoped
calls do not supply `catalogId`, and retired selection arguments are rejected.

The second enforces the access matrix. It signs in as the seeded `listener` and
checks that only released events are listed, that the unreleased event, its
recording, and its transcript all return `not_found` from every read and search
tool, and that a released transcript and a grounded search result are still
available, which asserts the documented listener transcript-access decision.
It also inserts a bookmark on a released and on a hidden recording and checks
that `list_bookmarks` returns only the released one.
It then signs in as the seeded account with no catalog grant and checks for
null catalog access in `who_am_i`, `not_found` for content calls, and schema
rejection for retired `catalogId` inputs. Each sign-in uses a fresh browser
context so one user's session cookie cannot leak into the next.

The suite keeps its own `test-mcp-*` Compose project and volume, then removes
both on exit. It resolves the test env file itself; inherited production
`APP_ENV`, config, and Compose project values are not used. Docker assigns
run-specific loopback ports, so an existing test stack and concurrent smoke runs
do not conflict. On a new machine, install the Playwright browser once with
`cd web && npx playwright install chromium`.

Run the smoke suite before merging any change to the tool contract, the
authorization path, or the transcript read path. It is the only test that
reaches the real stack, and it has caught contract regressions that the unit
suites passed.
