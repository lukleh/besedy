# Testing Standards

A test must fail when the product is wrong. Check the text, the number of rows or the
response itself, not only that something is visible or defined. Check what a role must
not see as well as what it may, and that a saved change survives a reload. Mock only what
you have to.

## Unit tests

`npm run test`. A `.test.ts` file runs in Node. If it tests browser behaviour, start it
with `/** @vitest-environment jsdom */`: without it, code guarded by `typeof window`
silently takes its server branch, and the test passes for the wrong reason.

## Browser tests

`just test-up` starts and seeds the stack, then `npm run test:e2e` runs against a
production build on `http://localhost:3002`. After a code change run `just test-rebuild`
first. `just mcp-smoke` tests MCP in a stack of its own.

The tests run several at a time against one database. Give a test people and records of its
own. Where it must change something that a test in another file also uses, declare the same
[lock](https://playwright.dev/docs/test-parallel#test-locks) on both, for example
`test.describe.configure({ lock: "event-release" })`. CI retries a failed test, so a clash
does not stop a pull request; it fails the nightly run.

Collect console errors with `createConsoleErrorCollector`
(`tests/e2e/helpers/navigation.ts`).

## Transcript Correction Smoke Check

`npm run test:correction-smoke` drives correction end to end against a real PostgreSQL,
because the parts most likely to break are those the unit tests mock. **Give it a
throwaway database**; the header of `scripts/correction-smoke.ts` has the commands.

## Layout Check

`tests/e2e/layout.spec.ts` opens every page in both languages and themes and fails on what
is cut off, covered, too small to tap, too faint to read or untranslated. It does not judge
whether a page looks good, and it does not open menus and dialogs. When it reports a
problem, fix the page, not the check.

## Backup and Restore Check

`bash web/scripts/backup-restore-check.sh` damages and restores the running test stack's
database with production's own recipes. It stops the web service for a while, so do not run
it together with the browser tests. It proves that the commands work, not that a particular
dump is good: for that, use `web/scripts/db-backup-restore-test.sh <dump>`.

## Phone Check Before a Deploy

`just device-check` runs a few checks in Chrome on an Android emulator and Safari on an iOS
Simulator, with touches from the phone's own system. The phone projects of the browser
tests imitate a phone in a desktop browser and cannot show how Android and iOS treat a
touch. CI does not run this check. Run it on a Mac before a deploy that changes the player,
menus, dialogs or offline playback.

The Mac needs:

- the test stack at `http://localhost:3002`, started there or through a forwarded port
- a running Android emulator with Chrome, and `adb` on the `PATH`
- Xcode with an iPhone simulator

`--project=Android` or `--project=iPhone` runs one phone. The simulator stays signed in as
the test catalog admin; if its Safari is signed in as someone else, sign out there first.
The lock screen's controls, the installed app and phone calls still need a real phone.
