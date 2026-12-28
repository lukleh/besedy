# Web Security Reference

The reasons and limits behind the web app's access control and deployment, and the rules a
change has to respect. What each role may do is in
`web/src/lib/policy/catalog-permissions.ts`, the decision behind it in
[ADR 0005](../adr/0005-catalog-permission-model.md), and headers, rate limits and the
session check in `web/src/proxy.ts`, `web/next.config.ts` and `web/src/lib/auth/`.

## Authentication

Only invited people can sign in. Self-registration would let anyone probe which addresses
exist and reach content nobody meant them to have. The first sign-in needs an address the
provider has verified, and an invitation to this deployment's catalog. The
`superadmin_email` in the container's `besedy.toml` needs no invitation, so protect that
mailbox and that file.

Blocking a person keeps their grants, so unblocking restores what they had. Deleting an
account does not keep the person out: whoever may manage the role in the address's last
invitation can invite it again.
Block the account of somebody who must not come back.

An invitation can be used once. It opens again only through a new invitation, and only when
the account that used it no longer exists (`web/src/lib/admission/pending-admission-sync.ts`).

Everything about accounts beyond access to the catalog comes from `/api/admin/users`, which
answers only system administrators: people without access, last activity, blocking, deleting
and the admin role. The people page asks for it only when its server part found that right.
Do not add these fields to the catalog's access list, which hosts can read.

### Redirects are decided in one place

In February 2026 production users were caught in a redirect loop between the sign-in page
and the catalog. The proxy and the sign-in page each decided on redirects and disagreed
about old cookies. Therefore:

- Keep every sign-in redirect in the proxy (`web/src/proxy.ts`). Do not add a server-side
  `redirect()` to the sign-in page or a check of the session in the browser.
- When you change the session cookie, also remove the old one from browsers.

## Route Protection

The proxy keeps signed-out visitors away from pages, but it does not authenticate
`/api/*`: every route handler must call its own guard. `tests/unit/api-route-guards.test.ts` finds a route
without one. It cannot tell whether the guard asks for the right permission.

Rate limiting depends on `TRUST_PROXY_HEADERS`; read the warning in
`web/.env.prod.example` before turning it on.

### Internal service routes

`/api/internal/*` answers only for loopback and container host names; under the public name
it returns the 404 of an unknown route. This is a filter on the `Host` header, not proof of
where a request came from. It holds because the tunnel forwards the public name, so do not
set `httpHostHeader` in the tunnel's configuration. Every handler still requires the
secret. Tools that call these routes, such as `catalog training-export`, have to run on the
web host.

To check a deployment, send
`POST https://<public hostname>/api/internal/ingest/example/complete`: it must answer 404.
The same request to `http://127.0.0.1:3000` on the host must answer 401 or 403.

## Access Control

Rules for changes:

- **Granting must not spread.** Only a catalog administrator may give or change a grant
  that carries `manage_access` or `see_unreleased`. Nobody changes their own access,
  administrators included: a role is given, not taken.
- **Admin accounts answer to admins.** Only a system administrator may change the catalog
  access or the display name of another system administrator's account.
- **The administration is not one permission.** Hosts, curators and catalog administrators
  open some of its pages. A page is for system administrators unless
  `web/src/lib/access/sprava-pages.ts` says otherwise, and opening a page opens no API.
- **Paths need a system administrator.** A source path decides which files the catalog
  imports and serves, so no catalog role can authorize changing one.
- **Seeing unreleased material does not open unfinished transcripts.** It widens which
  recordings exist for a person, not which text is fit to be read. For a recording in
  correction scope (an event's current primary recording, or any with a live correction
  workspace), the reader shows the published text or none, even before correction starts. The machine text that search
  and MCP fall back to must never become a fallback for the reading page
  ([ADR 0006](../adr/0006-transcript-correction.md)).
- **Publishing is not a third review.** A publisher cannot carry an unfinished or disputed
  passage past the two approvals.
- **Counts must match what a person may see.** Totals and filter options come from the
  same filtered data as the rows.
- **Never send raw database rows or file paths** to people who only read or listen. Paths
  belong only in responses behind an editing permission.
- **Bulk export and background jobs give a person no more than reading does.** The service
  secret identifies our own services; it does not authorize a person.
- **Consider both surfaces.** Through MCP, every active grant can read transcripts, even a
  `listener`, and nobody sees unreleased material. That is
  [deliberate](mcp-server.md#design-decision-listener-transcript-access-through-mcp), and
  changing the web's rule does not change it.

**Download permissions are a statement about the product, not a barrier.** Whoever may
play a recording receives its bytes, so `download_audio` only decides whether the page
offers a download. The original audio is different and is checked on every request. A
downloaded event includes transcript text only for people who may download transcripts.

## Deployment Security

One host runs everything with Docker Compose behind an outbound-only Cloudflare Tunnel. No
port is open to the internet, so there is no origin to reach around Cloudflare. The
containers' hardening is in `web/docker-compose.secure.yml`.

### If the web container is compromised

An attacker could:

- read all mounted audio and transcripts,
- write to the artwork, sources, uploads and corrections directories,
- read and change the database as the app's user (it cannot delete audit entries, but it
  can alter or forge them),
- start ingest and removal jobs with the service secret, which can delete recordings
  uploaded through the web,
- reach the containers on the same Docker networks,
- send data to the internet, which has to stay open for sign-in.

They could not write to the mounted audio, open connections to the host, the LAN or the
tailnet (see [egress-isolation.md](egress-isolation.md)), or read the tunnel's
credentials. A kernel exploit remains a low, accepted risk. Secrets are
environment variables and visible inside the container, which is acceptable for a home
deployment. Rotate all of them after a suspected compromise.

### ColBERT has no authentication

The search service answers anyone who can reach it and takes the index directory from the
caller. It is published only on the host's loopback address; do not expose it further.
Search from outside goes through the MCP server, which checks access. **Residual risk:**
every container that shares a Docker network with it, production web and the jobs API
included, can query it directly, past the access rules.
