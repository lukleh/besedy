# ADR 0005: Catalog permission model

- **Status:** Accepted
- **Date:** 2026-09-15
- **Revised:** 2026-12-28
- **Canonical references:** [Web security](../web/security.md#access-control), [MCP server](../web/mcp-server.md#access-matrix)

## Context

Catalog authorization is a single ordered scale, `LISTENER < VIEWER < MEMBER <
EDITOR < OWNER`. Gaining a capability requires moving up the scale, which also
widens visibility, because the scale carries two unrelated concerns at once:
_which material exists for an actor_ and _what the actor may do with it_.

Three concrete requirements cannot be expressed on that shape:

1. An account that may add other users to a catalog but must not release events.
   Neither role is above the other, so no ordered scale can hold both.
2. Transcript correction as an activity of its own, held by accounts that are
   otherwise ordinary readers.
3. Granting one capability to a single account without promoting it past
   everything else on the way.

The current shape also produces effects nobody chose. `canUseCatalogTabSwitcher`
requires event-edit rights, so every level below OWNER is locked to the events
view with no path to the recordings list. The bulk transcript export applies no
per-recording publication scoping.

## Decision

### One set of permissions, not one scale

An actor holds, per catalog, a **set of permissions**. Visibility is one of
them: `see_unreleased` widens what exists for the actor from released events and
published recordings to all events and recordings. It is not a separate value
and not a position on a ladder, so gaining a capability never widens visibility
and widening visibility never grants a capability.

Transcript publication is a different axis. For recordings in correction
scope, `see_unreleased` does not bypass the transcript reader's publication
gate. Recordings outside correction scope remain outside that gate in v1. Other
explicit permissions widen what an actor can see for a particular purpose:
`correct_transcripts` shows the live working text inside the correction surface,
`see_transcript_variants` shows machine variants, and
`download_original_transcript` delivers the configured default machine
source—or the frozen source once correction has started. These are
purpose-specific exceptions, not consequences of being able to see unreleased
events and recordings.

Two terms in this record are defined by [ADR 0006](0006-transcript-correction.md)
and mean exactly what it says. A recording is **in correction scope**
("correction-eligible") when it has a non-archived correction workspace or is
currently the primary recording of an event; a workspace latches the gate, so
demoting the recording later does not return it to machine text. The
**configured default machine transcript** is the search backend named by
`RAG_BACKEND_KEY`, the one default every consumer reads; the administrative
`TranscriptBackendPriority` table only orders the variant picker and supplies a
fallback when a recording lacks that backend's transcript.

Permissions are the semantics: every gate asks whether a permission is present,
never whether a level is high enough.

The typed capability layer stays, and permissions become what it is computed
from. `security.md` already requires route and page code to depend on that layer
rather than on ad hoc policy logic, it is consumed by pages, API routes, MCP and
the browser, and a bare permission set at the call site invites exactly the ad
hoc checks the layer exists to prevent. So `canViewCatalogTranscripts` and its
siblings survive as thin wrappers over `has(actor, 'read_transcripts')`, which
also keeps the mechanical step of the rework inside the policy layer instead of
spreading it across every caller.

### Roles are named permission sets

Roles and their permission mappings are defined in code. An account
stores a role name per catalog, not an expanded set. Adding a role is a commit,
not a migration and not a runtime editor.

`CatalogAccess.role` stores the role and `extraPermissions` sits beside it as a
list on the same row, so an account's effective set is readable without a join.
The legacy `accessLevel` column stayed as a write-time compatibility projection
during the migration window and was dropped on 2026-09-21, once every grant
carried a role (`20260921170000_drop_legacy_access_level`). Identifiers are
English and lower case; the Czech names in this record are what the interface
and this conversation use.

| Identifier      | Name here    |
| --------------- | ------------ |
| `listener`      | posluchač    |
| `reader`        | čtenář       |
| `corrector`     | korektor     |
| `host`          | hostitel     |
| `curator`       | redaktor     |
| `catalog_admin` | catalogAdmin |

`curator` rather than `editor` deliberately. The retired `EDITOR` level meant
metadata editing alone, while this role runs the catalog's editorial work;
reusing the word for a wider meaning is the kind of collision that misleads a
reader a year from now.

`catalog_admin` is a stored role like any other, so a person can hold it for one
catalog without being a system administrator. `isCatalogAdmin` is then true for
a system administrator **or** a holder of that role. Nobody holds it at
introduction.

### Extra permissions are additive only

An account may carry extra permissions on top of its role. Extras are added,
never subtracted, so the role name always remains a lower bound on what the
account may do.

Effective permissions = role permissions ∪ extras.

### Listening and reading are the product; file delivery is an exception

Besedy is used by listening to a recording and, optionally, following its
transcript — in the web application, or through an agent asking questions of the
corpus. That is what roles are for.

Taking audio or transcript files out of the application serves specific,
occasional purposes. Those permissions belong to the roles that run the catalog
— `redaktor` and `catalogAdmin`. Ordinary delivery permissions may also belong
to **individually named accounts** below them; privileged original-transcript
delivery may not. No role that describes an ordinary participant carries one.

This splits the catalogue in two: permissions that describe a kind of
participant, and permissions that describe an exception made for one person.

**This is a stance about what the product is, not a control boundary, and it
should not be mistaken for one.** A reader can select and copy a whole
transcript from the page, and an agent asked for the full text through MCP will
hand it over. Offline caching writes the audio bytes to the viewer's device,
where they sit in browser storage; what it withholds is a file the viewer can
easily use elsewhere, which is a matter of convenience rather than of
protection. Anyone determined to hold the corpus as data already can. What these
permissions decide is whether taking files out is a normal part of using Besedy
or an arrangement made with a particular person.

Because it is a stance rather than a control, the cost of holding it should be
counted honestly — and measured against production it is small. Of eighty
grants, seventy-seven are listeners who never had a download; two owners and one
member did. Audio downloads disappear for all three of them. Transcript
downloads disappear for one, because the two owners become hosts carrying
`download_transcripts` as an extra — the mechanism working as intended: the role
describes the ordinary case and the exception is named.

Offline caching therefore needs no permission of its own. It delivers bytes, but
it delivers the same listening `stream_audio` already describes.

### The span is the unit of work; the transcript is the unit of publication

Correction proceeds span by span and improves the corpus continuously. For a
recording in correction scope, reading a transcript from end to end is a
different act, and it opens only when the whole transcript has been checked and
**published**. Recordings outside correction scope keep their current
default-machine reader in v1 because they have no correction or publication
path.

Those two facts are not in tension; they answer different questions. Correction
in progress is kept apart: nothing a corrector writes leaves the correction
surface until the transcript is published. Publication replaces the machine text
for readers, search and agents with one fully checked snapshot. It is an
editorial statement about the whole transcript and cannot be made span by span.

A transcript in correction scope therefore carries publication pointers of its
own. The state belongs to the material, not to the actor, and a workflow
invariant permits it: every span needs two approvals for its current revision
and no disapproval. Publishing is a deliberate act by a curator or catalog
administrator, not an automatic consequence of the final approval.

**Like the stance on file delivery, this gate decides how the text is offered,
not whether it can be obtained.** Search returns passages from unpublished
transcripts, and an agent asked through MCP will hand over the whole of one.
What publication withholds is the transcript _as a document to sit and read_. It is
a statement about when a text is fit to be presented that way, not a boundary
around the words.

There is therefore still no permission for "corrected transcripts" as distinct
from "all transcripts". A `čtenář` holds `read_transcripts` and reads active
reader publications plus the default machine transcript for recordings outside
correction scope. Unchecked text in correction scope stays reachable in the
places where working on it is the point:

- inside the correction surface, which `correct_transcripts` grants;
- through explicitly privileged machine-variant and original-download surfaces;
- through search and agents, which are not reading surfaces — see below.

### Search is scoped by the event, never by the transcript

On the axis that decides what material exists for an actor, search behaves like
every other read: it returns material from released events, and an actor holding
`see_unreleased` searches the transcripts of unreleased ones too, in the web
application and through MCP alike. There is no special rule.

What does not enter into it is the transcript's reader-publication state. Search
works over the machine transcript until the first successful publication and
over the active search publication afterwards; corrections in progress reach it
no more than they reach anyone else. For recordings in correction scope,
publication gates _reading_ — the transcript view, its ordinary download and
the bulk export — and nothing else: an unpublished transcript's machine text
stays searchable, exactly as it is today. Ordinary unpublish removes the reader
publication but deliberately keeps the corrected search publication. Recordings
outside correction scope stay on their configured machine transcript for both
reading and search.

The invariant the code holds, that search must never be broader than transcript
access, therefore has to be read at the level of the **catalog**: an actor may
not search a catalog whose transcripts it may not read. It does not mean an
actor may not search a transcript it cannot open, which under the publication
gate is the normal case. The older comment predates transcript publication being
a state of the material rather than a property of the role, and rereading it the
old way would gate search and undo this decision.

This is deliberate and it follows a decision the MCP server already records: the
web transcript view hands a person the full text to read like a book, while
through MCP the transcript is background an agent draws on while answering a
question. Because `get_transcript` can return a full transcript, a reader can
obtain unreleased text by asking an agent for it. That asymmetry exists today,
is documented as intentional, and is not to be "fixed" by pointing either
surface at the other.

### Correction is its own activity

`correct_transcripts` is not an extension of reading. It grants the correction
surface, and access to the original text is part of that surface rather than a
general right to read machine output elsewhere. An account holding
`correct_transcripts` gains nothing in search, download, or MCP.

### Account tiers

| Tier         | Scope                                                                             |
| ------------ | --------------------------------------------------------------------------------- |
| superadmin   | Everything. Bootstrap account; not for daily use.                                 |
| admin        | Everything.                                                                       |
| catalogAdmin | Every permission within one catalog, as a wildcard rather than an enumerated set. |
| user         | A role and optional extras per catalog.                                           |

`catalogAdmin` is a wildcard so that new permissions accrue to it automatically
instead of needing to be added to a top role every time.

### Granting rule

Access is granted as roles, not as permissions. Two permissions are
**protected**: `manage_access` and `see_unreleased`.

- A holder of `manage_access` may assign any role that carries neither protected
  permission. Today that is `posluchač`, `čtenář` and `korektor`.
- The same test applies to the role being **replaced**. Changing, restoring, or
  revoking the access of an account that already holds a protected role is
  reserved to `catalogAdmin`, so a `hostitel` cannot demote a `redaktor` to
  `posluchač` or revoke them outright. Revocation is deliberately less strict
  about extras on an ordinary role: a `hostitel` may cut off a `čtenář` carrying
  an administrator-assigned extra, but may not edit or restore that grant.
- Nobody changes their own access. A holder of `manage_access` cannot assign
  themselves a role, protected or not; that is a `catalogAdmin` act.
- The catalog access of a system administrator's account changes only by another
  system administrator. Such an account needs no grant, and a grant would let
  the granting routes set its display name.
- Only `catalogAdmin` and above may assign a role that carries a protected
  permission (`hostitel`, `redaktor`), and only they may grant extras.

The granter need not hold what the assigned role carries: the test is on the
assigned role, not on the granter's own permissions. What the rule prevents is
a chain. Protecting `manage_access` generalizes the existing rule
that an OWNER cannot grant OWNER, which exists to stop self-propagating
privilege, and keeps the tier list load-bearing: `catalogAdmin` is the tier that
can mint accounts which grant. Protecting `see_unreleased` keeps unreleased
material an administrative decision: a `redaktor` sees it but cannot pass that
sight on. Because the test is on the permissions a role carries, a role added
later is classified without touching this rule.

Testing the replaced role as well as the assigned one keeps the two-sided check
for updates and restores. Revocation has its own predicate: it still protects
roles carrying `manage_access` or `see_unreleased`, but ignores extras because
the operation can only remove access. This prevents privilege from spreading
upward or a host stripping a protected role while still allowing the person on
hand to cut off an ordinary account in an incident.

Forbidding self-assignment is mostly new. Under a rule that let a granter pass
on only what it held, assigning to oneself gained nothing and the question never
arose; the two self-checks in the code today are narrow, one stopping an owner
demoting itself out of its own catalog and one stopping any account revoking its
own access. Granting by role removes the natural limit on everything else, so
the general prohibition has to be stated. It also keeps a role conferred rather
than taken, which is what makes the role name worth reading.

## Permission catalogue

### Material visibility

| Permission       | Covers                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `see_unreleased` | Unreleased events, unpublished and non-actionable recordings, and the state indicators that only make sense alongside them. It does not bypass publication for a transcript in correction scope. |

### Browsing and audio

| Permission          | Covers                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `browse_recordings` | The recordings list as a surface. Today this is an accident of the tab switcher; it becomes a choice. |
| `stream_audio`      | Playback, including offline caching.                                                                  |

### Transcripts

| Permission                | Covers                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_transcripts`        | Reading a transcript in correction scope once its reader publication is active; before then the reader sees progress, not text. Recordings outside correction scope retain the configured default machine transcript. |
| `see_transcript_variants` | That more than one machine backend exists: the per-recording picker. Administrative only; every other role reads the default backend.                                                        |
| `see_speakers`            | The diarization overlay. Administrative for the same reason as the line above: it is unevaluated machine output, it names nobody, and it currently tells an ordinary reader nothing useful. |

### Correction

| Permission            | Covers                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `correct_transcripts` | The correction surface: editing spans, approving, disapproving, commenting, and reading the frozen source within that surface. |
| `publish_transcript`  | Publishing, republishing and unpublishing a transcript that already satisfies the correction invariant. It grants no adjudication or override. |

### Search

| Permission           | Covers                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `search_transcripts` | Semantic and lexical search over every transcript in the catalog, published or not. Unlike `read_transcripts` it is not gated on transcript publication. |

### Curated metadata

| Permission            | Covers                                                       |
| --------------------- | ------------------------------------------------------------ |
| `edit_metadata`       | Per-recording curated metadata, including the verified flag. |
| `batch_edit_metadata` | Inline bulk editing across the recordings list.              |

### Editorial and publication

| Permission              | Covers                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `publish_recording`     | Recording publication state.                                                                                                                           |
| `manage_events`         | Creating, editing and deleting events; attaching, detaching and choosing the primary recording.                                                        |
| `release_events`        | Releasing an event to its audience.                                                                                                                    |
| `manage_event_posters`  | List and preview poster candidates; create candidates and remove unselected candidates. See [ADR 0009](0009-event-poster-publication.md).              |
| `publish_event_posters` | Select, replace, and unpublish an event's audience poster.                                                                                             |
| `manage_event_sources`  | Event source records.                                                                                                                                  |

### Access and configuration

| Permission              | Covers                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `manage_access`         | Granting and revoking access, including pending grants for accounts that have never signed in.                 |
| `manage_lookups`        | Recorder, location and album rows for this catalog, as established by [ADR 0007](0007-per-catalog-lookups.md). |
| `manage_catalog_config` | The catalog label and the correction guide. `catalogAdmin` only. Paths, flags and sync are system-level.       |

### File delivery

These permissions are held by `redaktor` and `catalogAdmin` according to the
role matrix. `download_audio`, `download_transcripts` and
`bulk_export_transcripts` may also be granted as named extras to lower roles;
since only `catalogAdmin` grants extras, such a grant comes from
`catalogAdmin`. `download_original_transcript` is role-only: it belongs to
`redaktor` and `catalogAdmin` and is not a grantable extra.

**Ordinary delivery is never broader than reading.** These permissions decide
whether an account may take files out, not which ordinary material it may take:
for recordings in correction scope, `download_transcripts` and bulk export
contain active reader publications only. Recordings outside correction scope
use their configured default machine transcript. Audio follows the existing
event and recording visibility rules.

`download_original_transcript` is the deliberate exception. It serves the
current configured default machine transcript to a curator or catalog
administrator before a correction workspace exists. Once correction starts, it
serves the frozen source before or after publication. It does not create a
workspace or make that source readable on the ordinary transcript page.

A `korektor` is not an exception to this. Their access to unchecked text is
access to a working surface, not a right to read it, so a `korektor` granted a
download still takes active reader publications and otherwise visible machine
transcripts for recordings outside correction scope.

| Permission                     | Covers                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `download_audio`               | The playable audio file. Original masters stay inside the `catalogAdmin` wildcard.                                          |
| `download_transcripts`         | File delivery of a transcript the account can already read.                                                                 |
| `download_original_transcript` | The current default machine transcript before correction starts, then the frozen source; available only to its editorial roles. |
| `bulk_export_transcripts`      | Catalog-wide export of transcripts currently readable by the account: active reader publications plus otherwise visible machine transcripts outside correction scope. It may initially contain no transcript from correction scope. |

### Outside the catalog scope

The admin panel, user management, audit log, browser errors, MCP usage
telemetry, transcript backend order, catalog sync, and a catalog's paths and
default and active flags remain system-level rights of `admin` and `superadmin`. Here "MCP usage" means
the administrative telemetry page, not permission to connect an MCP client;
client access follows active portal status, and catalog-scoped calls follow live
grants. No catalog permission opens any of these, nor any `/api/admin` route.

The administration is a shared section whose pages each check access. A person
sees only the pages their permissions open: `manage_access` opens People, which
uses the catalog's own access routes, and `manage_lookups` opens the lists. The
accounts themselves, on the same People page, stay with system administrators. Any
of these, `edit_correction_guide` and `bulk_export_transcripts` also open the
Catalog page, where each part checks its own permission; without the right to
edit the check rules a person reads them. `web/src/lib/access/sprava-pages.ts`
is the list.

`manage_access` or `publish_transcript` opens Check progress, which names the
people who check transcripts and how much each did in the last 30 days.
`correct_transcripts` alone does not. Without `see_unreleased` the page and its
data leave out every recording without a released event the person can open,
also from the totals and from what people did, archived checks included.

`publish_transcript` opens Uploads, but only to read how each upload turned out,
without the error message, the uploader's e-mail address or anything about the
job. Uploading, retrying, removing and the post-ingest command stay with system
administrators.

Catalog paths and flags were first listed under `manage_catalog_config` and
were moved here on 2026-10-20. A path decides which CSV files and transcript
tree a catalog imports and therefore which audio it serves, and nothing ties a
path to its own catalog, so a `catalogAdmin` who could set one could point their
catalog at another catalog's files and read everything in it. The default flag
changes which catalog every new account lands in, and the active flag would let
a `catalogAdmin` reopen a catalog an administrator had closed. All three reach
beyond the one catalog the grant covers, so they need the same authority as
creating a catalog. Deactivating a catalog clears both flags, so it needs the
same authority. Since 2026-12-28 no web page or API changes a path, not even for
a system administrator; that is done on the server with `archive:register
--update`. A `catalogAdmin` still changes the label, on the Catalog page.

## Roles

| Role            | Name here    | Permissions                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listener`      | posluchač    | `stream_audio`                                                                                                                                                                                                                                                                                                                                                                                    |
| `reader`        | čtenář       | + `read_transcripts`, `search_transcripts`                                                                                                                                                                                                                                                                                                                                                        |
| `corrector`     | korektor     | `reader` + `correct_transcripts`                                                                                                                                                                                                                                                                                                                                                                  |
| `host`          | hostitel     | `reader` + `correct_transcripts`, `manage_access`                                                                                                                                                                                                                                                                                                                                                 |
| `curator`       | redaktor     | `see_unreleased`, `browse_recordings`, `stream_audio`, `read_transcripts`, `search_transcripts`, `correct_transcripts`, `publish_transcript`, `edit_metadata`, `batch_edit_metadata`, `manage_lookups`, `publish_recording`, `manage_events`, `release_events`, `manage_event_posters`, `publish_event_posters`, `manage_event_sources`, and the file-delivery permissions |
| `catalog_admin` | catalogAdmin | wildcard, including `see_transcript_variants`, `see_speakers` and `manage_catalog_config`                                                                                                                                                                                                                                                                                                         |

Every role below `curator` sees released events and published recordings only,
because none of them holds `see_unreleased`.

`host` gained `correct_transcripts` on 2026-12-04, so the people who admit
correctors can check transcripts themselves. `correct_transcripts` is not a
protected permission, so the granting rule is unchanged: `host` is still
protected by `manage_access`, and publishing stays with `curator`.

Occupancy at introduction, from the production figures: 77 `listener`, two
`host` carrying `download_transcripts` as an extra, one `reader`, and the
administrator reaching every catalog through `isCatalogAdmin` without holding a
grant. `corrector` fills as people are asked; `curator` and `catalog_admin`
start empty.

## Consequences

- A transcript in correction scope gains stored reader and search publication
  pointers alongside `CatalogEntry.isPublished` and `CatalogEvent.released`.
  Every span being done is the workflow invariant that permits publication;
  publishing is an editorial act, and neither is an authorization decision.
- Because correction substitutes rather than gates, search needs no notion of
  correction state for authorization. Indexing does need a new effective-source
  resolver, used by every full and incremental sync, that chooses an activating
  publication, then the active search publication, then the configured machine
  transcript for each audio hash. After resolution it reuses the existing
  `transcript_fingerprint`, per-`audio_hash` delta, staged validation and atomic
  bundle cutover machinery.
- Keeping corrections apart until publication removes work rather than adding
  it. Before first publication the reader and ordinary downloads serve no text
  for a recording in correction scope, while search and MCP serve its machine
  transcript. After publication those surfaces resolve immutable corrected
  snapshots according to their separate reader and search pointers. Recordings
  outside correction scope keep their default machine transcript. No consumer
  merges partially corrected text. See [ADR
  0006](0006-transcript-correction.md).
- The catalog settings page was one permission and mixed access management,
  catalog configuration, event health and bulk transcript export. It is now
  separate pages and parts of the administration, each with its own check.
- `requiresReadyRecordingScope` and `requiresReleasedEventVisibilityScope` test
  equality against `LISTENER`. They must become `see_unreleased` checks before
  any new role is introduced, or the new role silently gains full visibility.
- The bulk export path must apply publication scoping. The delivery rule above
  scopes it to what the account can read.
- The recording page's "download original audio" item moves behind the
  `catalogAdmin` wildcard, and the transcript download route gains a variant
  parameter for the pre-correction text.
- Download controls disappear for almost every account. Today `MEMBER` and above
  see them; afterwards only accounts holding an explicit extra do. This is a
  visible product change, not only a policy one.
- A download permission bounds **file delivery, not text extraction.** A reader
  can copy a whole transcript from the page, and an agent asked for the full
  text through MCP can hand it over. If the goal is to control who holds the
  corpus as data rather than who gets a convenient button, download permissions
  alone do not achieve it.
- `manage_lookups` assumes the lookups are per catalog, which they are not
  originally. That change carries its own migration, identifier and invariant
  concerns and is a prerequisite for nothing, so it has its own record: [ADR
  0007](0007-per-catalog-lookups.md). `redaktor` carries the permission from the
  moment that record lands; before then there is no catalog for it to govern.
- The mechanical part of the rework preserves behaviour — `accessLevelAtLeast`
  calls become permission checks inside the policy layer, and the capability
  objects above it keep their shape. **Assigning the roles does not**, and that
  is intended rather than incidental. Measured in production the whole of it is
  three accounts:

  | Today      | Count | Becomes    | Effect                                                                     |
  | ---------- | ----- | ---------- | -------------------------------------------------------------------------- |
  | `LISTENER` | 77    | `listener` | unchanged                                                                  |
  | `MEMBER`   | 1     | `reader`   | loses downloads, sight of unreleased material, and the diarization overlay |
  | `OWNER`    | 2     | `host`     | loses the editorial rights below                                           |
  | `VIEWER`   | 0     | `reader`   | nobody holds it                                                            |
  | `EDITOR`   | 0     | `curator`  | nobody holds it                                                            |

- Neither owner is the administrator, who holds no catalog grant at all and
  reaches the catalog through `isCatalogAdmin`. As `host` the two of them keep
  listening, reading, searching and managing access, and give up unreleased
  visibility, event management and release, recording publication, metadata
  editing, posters, sources, the diarization overlay, audio
  downloads and the settings page. That is acceptable because it is not what
  they do: in practice they add users and occasionally download a transcript,
  and the transcript download they keep, as an extra. The role finally describes
  the work rather than the history.
- `curator` starts empty, so the editorial rights it names sit with the
  `catalog_admin` until somebody is given them.
- **The transcript publication gate must not ship with the permission rework.**
  It can only arrive together with the correction system, because until then
  nothing is published and nothing can publish anything. Switching it on earlier
  would remove every transcript in correction scope from every account that can
  currently read transcripts, including editorial roles. Recordings outside
  correction scope are unaffected. Until corrections exist, `read_transcripts`
  means what it means today: read the transcript. This is a condition on the
  order of work, not an implicit consequence of it.

## Settled points

- **Unreleased material stops at `redaktor`.** An event cannot be released by
  someone who cannot see it, so `redaktor` holds both `see_unreleased` and
  `release_events`. In practice "unreleased material is for administrators only"
  means `redaktor` and `catalogAdmin`; every role below them loses visibility it
  has today. `see_unreleased` is protected, so only `catalogAdmin` and above can
  assign a role that carries it, and no role can extend it as an extra.
- **`čtenář` and `korektor` stay separate roles.** Folding `correct_transcripts`
  into `čtenář` was considered: the two-attestation rule rather than the
  permission is what protects what readers see, so opening the tool widely is
  safe, and the hours involved argue for the largest possible pool. It was
  rejected because the role is a step rather than a cap — a `hostitel` assigns
  `korektor` with no administrative involvement, so the pool grows without
  merging anything. Keeping them apart also makes being a corrector something a
  person accepts rather than something that arrives with reading, and gives a
  moment at which the editorial convention is handed over. Merging later costs
  one line; unmerging would take something away from people who already had it.
- **A `hostitel` invites anyone below `hostitel`.** Below means a role carrying
  neither protected permission, so a `hostitel` assigns `posluchač`, `čtenář`
  and `korektor` and nothing else — to other people, and to accounts that do not
  already hold a protected role.
- **No transcript in correction scope is readable at launch, and that is
  accepted.** Nothing is published until a whole transcript has been checked,
  and a recording runs to three hours and several hundred spans, so the first
  one a reader can open is weeks of work by two people away. Nothing is
  backfilled and no machine transcript in correction scope is grandfathered
  into reader publication. Recordings outside correction scope retain their
  existing machine transcripts.
- **Listeners are made readers; they do not become them.** Nothing promotes
  anyone automatically. Someone changes each account, and the change waits until
  the correction system has been tried and trusted — not until it merely exists,
  and not until the corpus is corrected. Until then the 77 `LISTENER` grants
  measured in production stay as they are, which makes every step of this rework
  invisible to all but three accounts.
- **What a new reader gets first for recordings in correction scope is search,
  not reading.** `search_transcripts` works from the first day over every
  transcript;
  `read_transcripts` returns no transcript in correction scope until it is
  published, and at twenty to thirty-five person-hours per recording across 198
  recordings, most never will be. Machine transcripts outside correction scope
  remain readable. That is a coherent product — gated reading arrives one
  transcript at a time — but it should not be promised as anything else.
- **Unchecked text in correction scope is withheld from reading, not from use.**
  A `čtenář` opening a recording in correction scope whose transcript is not
  yet published sees how far checking has got, not the machine text. The same
  machine text still reaches them through search and through an agent's answer,
  where it is a source rather than a document, and where the caution the MCP
  server asks agents to give still applies. Publishing is what turns that
  transcript into something to read; recordings outside correction scope stay
  outside this workflow.
- **Corrections in progress reach nobody outside the correction surface.** Not
  the reading surfaces, not search, not agents. Publication is the moment a
  complete corrected snapshot becomes eligible for those consumers. Reader and
  search pointers may later diverge by explicit unpublish, never by exposing a
  partial draft.
- **Publication follows the recording vocabulary.** A recording is published,
  an event is released, and a transcript is published. Each is a state of the
  material rather than of the actor, each is permitted by a workflow invariant,
  and each is performed deliberately by a person.
- **Machine-output views are administrative.** Two permissions sit with
  `catalogAdmin` alone for the same reason: they expose raw model output that
  has not been evaluated and that tells an ordinary user nothing useful yet.
  `see_transcript_variants` covers the backend picker, so
  every other role reads the one default, the search backend named by
  `RAG_BACKEND_KEY`; `TranscriptBackendPriority` only orders that picker.
  `see_speakers` covers the diarization overlay, which distinguishes turns
  without naming anyone. Both are candidates to open later — diarization once
  speaker attribution becomes a phase of correction — but neither earns a place
  in a role today.
- **A published transcript therefore carries no speaker information for its
  audience**, in material that is by its nature discussion. This is accepted for
  now rather than overlooked: the overlay identifies nobody, and attributing
  speech is a later phase built on the same span mechanism.
- **Poster upload and poster publication are separate permissions, and sources
  remain separate from both.** See [ADR 0009](0009-event-poster-publication.md).
- **Downloaded audio is the playable file.** Original masters are not part of
  any role.
- **File delivery starts at `redaktor`.** No role describing an ordinary
  participant carries a download. Ordinary delivery can be granted to a named
  account below `redaktor`; original-transcript delivery cannot, because it is
  reserved to the editorial roles.
- **Lookups become per-catalog**, which turns `manage_lookups` into an ordinary
  catalog permission and removes the cross-catalog write path that
  `requireEditorOnAnyCatalog` opened. Recorded separately in [ADR
  0007](0007-per-catalog-lookups.md).
