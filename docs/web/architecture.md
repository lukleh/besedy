# Web Application Architecture

Next.js App Router with Prisma, PostgreSQL and Better Auth; versions are in
`web/package.json`. This page holds the rules that are not visible in one file.
Offline mode is in [offline.md](offline.md), access rules are in
[security.md](security.md).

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

Pages follow one pattern: the server page checks access and resolves redirects,
and a client child loads the main data with React Query. After a write, invalidate
the related query keys.

## API routes

Each `route.ts` decides who may call it; see [security.md](security.md#route-protection).
Hiding a button is never an authorization check. No route falls back to another catalog:
the website serves the one in `BESEDY_ARCHIVE_ID`
([single-archive.md](single-archive.md)).

## Events and recordings

An event page plays its preferred recording and offers no recorder switcher; choosing
between captures is an editor's task. A direct recording link keeps its exact audio hash,
because search results, corrections and saved positions refer to that one capture. For the
same reason a download never silently switches to another capture of the event.

## Transcript correction

Derive the state of a piece only with `spanStatesSql`
(`web/src/lib/correction/span-state-sql.ts`). Do not write the two-approval rule a second
time. What the pieces are is decided in [ADR 0018](../adr/0018-correction-gaps-are-pieces.md),
and publication in [data-model.md](../data-model.md#publication-waits-for-the-index).

## Responsive Design

Below 768px the app shows its mobile layout. Two techniques, chosen by what is inside:

- **Popups and drawers** use viewport queries, and both the desktop and the mobile tree are
  rendered. Gate the `open` state so that only the visible one can open: a portal escapes
  its parent's `display: none`, so otherwise both open at once. Copy `ResponsiveSelect`.
- **Content areas** use container queries, because their width is not the window's.
- A phone in landscape is wider than 768px. Add the `landscape-mobile` variant beside the
  `md:` classes, or it gets the desktop layout.

## Updates and launch of the installed app

- A new version applies itself after a day, once nobody is using the page. It waits for playback, downloads and uploads. Unsaved
  corrections survive the reload.
- Signed-out pages update without asking, because an outdated sign-in page can break
  sign-in.
- `WEB_VERSION` changes only with files that affect the browser. When you add a new kind
  of input to the web build, add it to that list, or people keep the old version.
- iOS keeps the start address from the day the app was added to the Home Screen, so older
  installations resume on the last page only after they are added again. Do not change the
  manifest's `id`; browsers would treat the app as a new one.
