# Architecture Decision Records

ADRs capture decisions whose rationale spans more than one module or service.
They do not replace the canonical operational and data-contract documentation;
each record links to those references.

## Status meanings

- **Proposed:** under review and not yet a repository contract.
- **Accepted:** the current architectural direction.
- **Superseded:** retained for history and linked to its replacement.
- **Deprecated:** still present for compatibility but must not be extended.

## Index

| ADR                                      | Status   | Decision                                                                                 |
| ---------------------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| [0001](0001-audio-identity.md)           | Accepted | Typed decoded-audio identity; untyped catalogs unsupported                               |
| [0002](0002-artifact-generations.md)     | Accepted | Timestamped generations, stable symlinks, and full-hash leaves                           |
| [0003](0003-web-catalog-projection.md)   | Accepted | CSV ingest ownership and PostgreSQL serving projection                                   |
| [0004](0004-system-boundaries.md)        | Accepted | Python, web, jobs, and backend responsibility boundaries                                 |
| [0005](0005-catalog-permission-model.md) | Accepted | Permission sets with visibility as one permission, roles as named presets                |
| [0006](0006-transcript-correction.md)    | Accepted | Human transcript correction as a time-anchored layer that substitutes for machine output |
| [0007](0007-per-catalog-lookups.md)      | Accepted | Recorder, location and album rows belong to one catalog                                  |
| [0008](0008-web-recording-ingest.md)     | Accepted | Web-triggered recording ingest via a host Prefect worker; duplicates rejected            |
| [0009](0009-event-poster-publication.md) | Accepted | Immutable event-poster candidates with explicit publication and separate upload/publish authority |
| [0010](0010-event-page-draft-poster-preview.md) | Accepted | The event page previews the latest draft poster for actors with draft visibility |
| [0011](0011-poster-to-artwork-rename.md) | Accepted | Rename "poster" to "artwork" ("plakát" to "obálka") across schema, storage, API, and CLI |
| [0012](0012-correction-data-contract.md) | Proposed | Correction spans from decoded VAD chunks and an append-only data contract for training reuse |
| [0013](0013-jobs-runtime-after-deep-search.md) | Proposed | Retain the remaining Prefect flows while evaluating the cost and recovery obligations of a database queue |
| [0014](0014-single-archive-event-listening.md) | Accepted | One website catalog, preferred-capture event listening, page-owned playback and Downloads-centered offline navigation; staged rollout |
| [0015](0015-remote-transcription-service.md) | Proposed | An optional transcription backend may send audio to a remote service; never in the default pipeline |
| [0016](0016-correction-source-without-decoded-chunks.md) | Proposed | A transcript without decoded chunks can be a check source: same VAD cut, words placed by their start; a host job may start from a named source |
| [0017](0017-correction-stretches-between-spans.md) | Superseded by 0018 | Stretches of at least 10 s between spans show in a check, play there, and can be marked as nothing to transcribe or speech missing |
| [0018](0018-correction-gaps-are-pieces.md) | Proposed | A gap of at least 10 s between segments is a stored piece of the check like a segment: text, two approvals, notes, flags, history and a link; left out of training and, when empty, of the published transcript |

When a decision changes, add a new ADR and mark the old record superseded. Do
not rewrite old context to make it appear that the new design always existed.
