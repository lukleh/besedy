# Offline Mode

A person downloads events while online and can then listen and read without a
connection. Downloads (`/downloads`) is the offline library; a downloaded event opens
at its normal URL, in the normal page. There is no offline catalog, search or editing.

- An open event keeps playing its downloaded recording when the connection drops.
- The crossed-Wi-Fi icon in the header is the only connectivity indicator. Losing the
  connection never covers the page, navigates away or stops playback.
- An event that was not downloaded says so, instead of showing a page that fails.

## The online/offline content seam

Online and offline are modes of the same pages. The event and recording pages get the
same response shapes from the API or, through
`web/src/lib/offline/local-source.ts`, from a complete local package. Do not build a
second offline page or infer offline behaviour from the route.

- **The source follows the request, not `navigator.onLine`**, which does not prove
  that a request will succeed. If the request works, the page shows server data; if it
  fails, the local package.
- **Audio prefers a complete local package even while online.** The bytes are the same
  by hash, and the switch to offline stops being a special case. The local URL carries
  `local=1`, which the worker and the server ignore, so that the browser treats it as a
  new media resource instead of resuming a network stream that may have died.
- React Query's default `online` network mode pauses a query before it runs once the
  browser reports offline, so the fallback would never be reached. Every reader behind
  `withLocalFallback` therefore sets `networkMode: "offlineFirst"`, and queries that
  read only IndexedDB set `"always"`.
- The local source derives what is allowed from the package. The only stored
  right it uses is whether speaker labels may be shown; the manager refreshes it on
  reconnect.
- The service worker carries bytes. It does not decide which page is shown and does
  not own downloads.

A failed navigation returns the cached, session-free `/downloads` document at the
requested URL, and that document renders Downloads or the event from the URL. It
contains no session or event data. Normal HTML and API responses are never cached, so
a stale page is never mistaken for an authenticated one.

## Audio in the browser

Audio is stored in 2 MiB chunks in Cache Storage, and the service worker answers range
requests from them.

- **Each `206` carries at most 4 MiB** (`MAX_RANGE_RESPONSE_BYTES` in
  `web/public/sw.js`), however much is asked for. Safari on iOS keeps every byte a
  service worker sends it in the GPU process and does not stop reading, so an uncapped
  answer for a recording of several hours made WebKit kill the page.
- WebKit downloads and plays the AAC-in-MP4 copy when there is one.
- The page's `getAudioCacheKey` and the worker's `getCacheKey` must agree.

To diagnose playback on a device, select the connection or offline indicator in the
player: it shows whether the audio comes from the network or the worker cache, and an
event log. On an iPhone turn Wi-Fi off too, because airplane mode can leave it on.

## Downloads

`web/src/lib/offline/download-manager.ts` runs downloads in the page, because an idle
service worker is not a reliable owner of a long transfer. They continue only while an
app page is open.

- **A registry row never proves that a download plays.** At startup every package and
  chunk is checked. A damaged one becomes retryable, and Retry continues from the part
  that survived. A lost connection while fetching the transcript or artwork
  leaves the download incomplete. A server error must do the same, but today it is stored
  as "has none" ([known defect](../review-follow-ups.md#downloads-and-offline)).
- A package in an older format is not converted. It keeps its row, loses its content
  and has to be downloaded again. Unsent listening progress is always kept.
- Web Locks keep two tabs from running the queue or changing one download at once. A
  third lock (`besedy-audio-cache:<cache key>`) is shared with the worker: before the
  worker deletes a damaged download it takes the lock and checks that the metadata is
  still what it read, so it cannot delete a repaired copy. Without Web Locks the worker
  deletes nothing, and a damaged chunk needs a manual remove and a new download.
- Once saving a position fails, later positions of that view go through the queue too,
  so an older position never overwrites a newer one.

**Permissions.** On startup and reconnect the manager checks the account's rights
again and removes a stored transcript, or its speaker labels, when the right is gone.
It cannot do that on a device that stays offline, and a network or sign-in failure does
not count as a refusal. Signing out deletes the database and the protected caches.
