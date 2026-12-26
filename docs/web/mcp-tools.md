# Besedy MCP Tools

The tools describe themselves: `tools/list` returns each tool's description,
arguments, limits and output schema, defined in `web/src/lib/mcp/tools/`. This page
explains why they behave as they do. Access rules, authentication and telemetry are
in [mcp-server.md](mcp-server.md).

## For every tool

- The server must be usable without the optional Besedy skill and by clients that
  ignore `structuredContent`. Tool descriptions therefore carry the usage rules, and
  search and transcript calls also render their evidence, and its caveats, as text.
- Results contain only what the agent workflow needs. Empty fields, duplicates and
  internal values (web roles, curation flags, chunk IDs, retrieval scores, transcript
  backends) are left out on purpose, and so are audio URLs and file paths. Add a
  field back only when an observed agent behaviour needs it.
- No tool takes a catalog, and there is no `list_catalogs`: the deployment is bound
  to one. Results still carry `catalogId` as provenance. `who_am_i` reports the
  catalog under the older name `archive`; clients must keep reading that name.
- Input objects reject unknown fields. After a contract change, clients have to
  refresh their tool schemas.
- A list cursor is a position in the sort order, not a reference to an item, so
  renamed or deleted items never break it. It is valid only with the same catalog,
  order and filters.

## Transcripts

`get_transcript` reads the text that search indexes: the corrected transcript once it
is published for search, otherwise the one `RAG_BACKEND_KEY` selects. Its time window
is half-open but keeps whole segments. Full mode stops at 200,000 characters
(`response_too_large`); use page mode or a narrower window then.

Segment and match links seek to the passage and stop once at its end; pressing play
again continues.

## Search

`search_transcripts` ranks passages by meaning and is never exhaustive: an empty
result does not show that a topic is absent. `find_transcript_mentions` matches
wording exhaustively, but does no stemming, so another word form is a miss. Its
`totalMatches` counts index chunks, not events.

- Both cover each event's primary recording only. The other recordings are parallel
  captures of the same session and would return the same passages again, so they are
  not independent evidence either. `includeSecondaryRecordings`, or naming a
  recording in `audioHashes`, overrides this.
- `locationIds` and `dateYears` refer to the event. A hidden or unknown ID in
  `eventIds` or `audioHashes` fails the whole call with `not_found`.
- Each result has a `transcriptRequest` for `get_transcript`. Unchanged, it replays
  only the passage already shown, so an agent has to widen the times to verify it.
  When it is `null` there is no transcript to check against, and the passage must not
  be used as important evidence on its own.

## Bookmarks

`list_bookmarks` exists only for a client granted `besedy:bookmarks`. It returns the
caller's own bookmarks, and hides one while its recording is not visible. The comment
is the user's note, never evidence of what was said; the excerpt is a snapshot that
later corrections do not update.

## Errors

Expected failures set `isError: true` and return `code`, `message` and `retryable`.
Retry automatically only when `retryable` is `true`. `not_found` also covers content
hidden by access policy. `search_not_configured` means the catalog has no search
index and is permanent; `search_unavailable` is temporary. Schema errors come from
the MCP SDK before a tool runs and have another shape.
