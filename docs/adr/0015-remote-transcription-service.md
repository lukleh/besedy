# ADR 0015: An optional remote transcription service

- **Status:** Proposed
- **Date:** 2026-12-11
- **Canonical references:** [ML backends](../backends.md#gemini-transcribe-remote-service), [system boundaries](0004-system-boundaries.md), [correction data contract](0012-correction-data-contract.md)

## Context

Every transcription backend so far runs a model in a GPU container on the
operator's host, and no audio leaves that host. Google's Gemini Transcribe 1
is a hosted service: it accepts a recording of up to eight hours in one
request and returns the words with their timings. A trial on a 3.5 hour Czech
recording finished in under a minute and returned more of the speech than
faster-whisper large-v3, without what looks like invented text from faster-whisper
during a break. Its accuracy has not been measured against a corrected
transcript.

## Decision

Besedy may offer a transcription backend that sends audio to a remote service,
under these conditions:

- **Opt-in.** No shipped configuration enables it. An operator adds the
  workflow entry and supplies the API key.
- **Never a default pipeline workflow in shipped examples.** Ingest requires
  every default workflow's output, so a remote outage must not be able to
  block uploads.
- **Same contract.** It is one more workflow ID that writes the canonical
  `transcript.json` under `<workflow>/<output-component>/<audio_hash>/`. Fields
  the service does not provide (confidence) are `null`; nothing is invented.
- **Same runtime shape.** The worker is a container started by the workflow
  runner like the others, without a GPU. The runner needs no second execution
  path.
- **The upload is removed** from the service once the transcript is fetched.

`gemini-transcribe` is the first such backend.

## Consequences

- The operator decides per deployment whether recordings may be sent to the
  provider, and on which billing tier; the provider's data-use terms depend on
  it.
- A remote transcript is not reproducible: the provider can change the model
  behind the same name. The output path still names the model ID, so
  skip-if-exists treats an existing transcript as final.
- The transcript check keeps faster-whisper as its only source, because it
  needs the decoded VAD regions that the remote service does not report.
- The API key reaches the container the way `HF_TOKEN` does, as a forwarded
  environment variable.
