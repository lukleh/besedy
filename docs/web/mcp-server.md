# Besedy MCP Server

A remote, read-only MCP server inside the web app: an authenticated AI client can
find events, read metadata and transcripts, and search. It exposes no audio, storage
paths, changes, administration or job control. What the tools do is in
[mcp-tools.md](mcp-tools.md), deferred work in
[mcp-follow-ups.md](mcp-follow-ups.md), and the commands to connect a client in the
[README](../../README.md#ai-agent-access-mcp).

It uses the `@modelcontextprotocol/server` 2.x SDK and the MCP 2026-07-28 protocol.
Do not replace it with the legacy `@modelcontextprotocol/sdk` package or the v1
compatibility server.

## Rules for the code

- Web and MCP share the listener visibility rules in `web/src/lib/policy` and
  `web/src/lib/catalog-events`. MCP adds transcript reads and search for everyone with
  access to the catalog; it never widens visibility.
- Authorization is rebuilt on every request: token, live consent, portal status and
  catalog grant. The effective scopes are those in both the token and the current
  consent, so an old token cannot keep a revoked scope.
- Tool discovery is not authorization. Everyone with access to the catalog sees every
  tool except `list_bookmarks`, and every content call still checks access itself.
- Tools call the shared read services, never Besedy's own HTTP routes, and contain
  no policy or authorization queries of their own.
- Use `not_found` where another answer would reveal that something hidden exists.
- Limits are enforced on the server even when a client asks for more.
- `who_am_i` is the smallest example to copy for a new tool.

## Authentication and transport

Sign-in is OAuth through the app's own Better Auth, so whoever cannot enter Besedy cannot
use MCP, and blocking a person blocks both.

- **Tokens can be revoked at once.** Every request checks that the access token's row and
  the person's consent still exist. Deleting a consent also removes its refresh tokens;
  database triggers enforce that, so an old connection cannot come back.
- **Refresh tokens stay stable across refreshes.** `offline_access` is advertised in the
  401 challenge and added to MCP authorization requests that omit it, and each refresh
  extends the presented refresh token in place instead of rotating it into a single-use
  successor. Clients that do not persist rotated refresh tokens (such as Gemini's
  persistent-linking connector) or retry after a dropped response stay connected until
  their consent, client, or user access is revoked.
- **Do not remove the lock around refreshes** (`web/src/lib/mcp/refresh-token-lock.ts`).
  Some clients, Codex among them, refresh one token several times at once when they start,
  and serialized handling keeps in-place refresh persistence race-free.
- **Client registration is open** because a client registers before anyone is signed in.
  It gives no access: the person still has to sign in and consent, and PKCE and exact
  redirect addresses are required.
- **Adding an OAuth grant type opens it to every stored client that already lists it.**
  Clients may list grants Besedy does not support, as Claude's does.
- The consent page shows the client's name and ID, and says when its origin is unverified.
- Rate limits are per process. Limit anonymous traffic in front of the app, and use a
  shared limit if there is ever more than one instance.

Production has MCP off by default. Turn it on with `BESEDY_MCP_ENABLED=true`, only with an
HTTPS `AUTH_URL`.

## Access matrix

MCP shows everyone the same thing, whatever their role in the web app: released events and
published, playable recordings linked to one, with their transcripts. The conditions are
those of a `listener`.

| Person | Can read |
| --- | --- |
| Not signed in, pending or blocked | nothing |
| Active, without access to the catalog | nothing; every request is refused with HTTP 403, even listing the tools |
| Any role in the catalog | released material, transcripts included |
| System administrator | the same, without needing a role |

Nobody sees unreleased material through MCP, not even curators and administrators. ADR 0005
says that `see_unreleased` widens search through MCP too. It does not; this page is right.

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

- Do not "fix" the web's denial by pointing at MCP or the other way round, and do not
  describe MCP access as excerpts only.
- Withholding transcripts from listeners on both surfaces would be a new MCP rule, not a
  change of listener visibility.
- Tests that assert listener access to transcripts through MCP assert this decision.

### Design decision: bookmarks behind their own scope

Comments on bookmarks are private notes, not corpus data, so a client gets
`list_bookmarks` only when the person granted it the `besedy:bookmarks` scope. A
connection authorized before that scope existed has to be authorized again. Bookmarks on
unreleased recordings stay hidden here even from a curator.

## Usage telemetry

The AI tab of the Operations page (`/admin/operations?tab=ai`) shows who asked from which
client in the last 30 days and how often it failed. The weekly report
(`web/scripts/weekly-report.sh`) counts the tools; `web/scripts/mcp-usage-retention.sh`
deletes old rows. Deleting an account clears the link to the person but not the stored
actor ID.

**Never record** tokens, search queries, transcript text, complete arguments or
response content, neither here nor in logs, metrics or errors. Denied requests also
go to `audit_log` with `resource = 'mcp'`. A failed telemetry write is logged and must
not change the tool result.

## Testing

Unit tests (`web/tests/unit/mcp-*.test.ts`) mock the database, so they prove wiring
only. Run the smoke suite before merging a change to the tool contract, the
authorization path or the transcript read path:

```bash
just mcp-smoke
```

It drives the real sign-in, consent, tokens and every tool against its own copy of
the test stack, never production, and can run next to other stacks. It asserts the
access matrix above, including listener access to transcripts. On a new machine,
install the browser once: `cd web && npx playwright install chromium`.

A change of access is complete only when the matrix above is updated and web access
still behaves as before.
