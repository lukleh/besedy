# Container Egress Isolation

Installed per host with the steps below. It replaces an earlier control that
matched one hardcoded Docker subnet: networks got other subnets when they were
recreated, so its rules stayed loaded and matched nothing. Discovering subnets
dynamically was rejected ([PR #123](https://github.com/lukleh/besedy/pull/123)) as
too much machinery that still failed open.

## Threat Model and Scope

A compromised Besedy container (web, jobs API, Prefect worker or server,
ColBERT, a GPU backend, a database) must not be able to pivot to:

- the host itself, on any of its addresses and ports: LAN, tailnet, libvirt,
  Docker bridge gateways, and ports the host publishes for other containers;
- the LAN (`192.168.0.0/16`, `10.0.0.0/8`, `172.16.0.0/12`);
- the tailnet (`100.64.0.0/10`) and link-local (`169.254.0.0/16`);
- anything over IPv6.

Outbound internet stays open: OAuth, Web Push,
Hugging Face model downloads, and the npm registry for the OAuth mock.

The policy covers **every** container on a Besedy network, in production,
development, and test alike: dev and test containers run the same code and
downloaded models as production. Containers that join only non-Besedy
networks (for example Trivy in `web/scripts/security-update-check.sh` on
Docker's default bridge) are out of scope.

## Design

Two parts, both static:

1. **Fixed bridge names.** Every network Besedy creates uses a Linux bridge named
   `br-bsdy*`. Subnets stay automatic, and the policy never refers to them. A new network
   needs such a name and `enable_ipv6: false`; `tests/test_egress_isolation.py` checks
   the Compose files it lists, so add a new one there.

2. **One nftables table**
   ([`web/setup/egress/besedy-egress.nft`](../../web/setup/egress/besedy-egress.nft)),
   loaded at boot by `besedy-container-egress.service`. It drops new connections from
   those bridges to the host, to private ranges and over IPv6.

Why this shape:

- **Nothing can bypass it.** In nftables a drop in any base chain is final; an
  accept elsewhere only ends that chain. Tailscale's `ts-forward` accept for
  tailnet traffic and ufw's SSH accept in `INPUT` both run in other tables and
  cannot let a dropped packet through. Docker, ufw, Tailscale, and libvirt
  never write to this table.
- **Every attached network is covered.** The match is on the input interface
  prefix, so it does not matter which network carries a container's default
  route, whether a container sits on several networks, or whether a process
  binds a socket to another interface (`SO_BINDTODEVICE`).
- **Host ports are covered in one place.** `prerouting` sees traffic to the
  host before the `INPUT`/`FORWARD` split and before DNAT, so the same rule
  stops SSH, SMB, NFS, and the host's published container ports.
- **Inbound keeps working.** Replies to connections opened into a container
  (cloudflared to the production web port, the LAN to dev web, the host CLI to
  ColBERT) are `established` and pass.
- **Container-to-container traffic is unaffected.** Containers on the same
  network talk over the bridge without reaching IP `prerouting` while
  `br_netfilter` is not loaded, which is the case on this host. Docker's own
  network isolation is not touched.
- **DNS needs no exception here.** When the host's resolver is on loopback
  (systemd-resolved's `127.0.0.53`, as on this host), Docker's embedded
  resolver forwards queries from the host's network namespace, not through the
  container's bridge. On a host whose `/etc/resolv.conf` lists a LAN DNS server
  directly, Docker forwards from the container's namespace and the policy
  drops it; `egress-check` probes DNS from every container to catch that.
- **Atomic, persistent, no reconciler.** `nft -f` replaces the table in one
  transaction and changes nothing if the file does not parse. The table
  survives Docker restarts, `ufw reload`, and network recreation (it matches
  names, not existing interfaces); the unit reloads it at boot.

### No route to the host

`host.docker.internal` is not available in any container. ColBERT is reached over
the internal Docker networks, and its host port binds `127.0.0.1` for the host CLI. A
development Prefect worker cannot call a web app that runs outside Compose; use
the dev web container. The ingest worker runs on the host and is not affected.

## Installing on a Host

Run once per host, during a maintenance window. Containers lose access to the
host and LAN as soon as the table loads, so ColBERT must already be reachable
over the internal Docker networks (step 2) before production web is checked.

1. Update the env files that set `RAG_COLBERT_URL` (the resolved
   `web.env.prod` and `web.env.dev`) to `http://besedy-colbert:8192/query`,
   and in `web.env.test` to the test stack's own
   `http://rag-mock:18192/query`. They override the compose default.
   `scripts/run_web_compose.sh` refuses to create or change containers while a
   web env value still names `host.docker.internal`, so a checkout with this
   change cannot deploy web against an old env file; `ps`, `logs`, `exec`,
   `down`, and the cron monitors keep working. Stop the host ingest worker for
   the window: its ColBERT index updates run the `colbert` service from its own
   checkout.
2. Recreate every Besedy network so it gets its bridge name. Bridge names are
   set only at creation, and the shared networks can only be removed once every
   container has left them. From the deploy checkout of each stack:

   ```bash
   # Each `down` also removes that project's own network.
   just prod-down; just dev-down; just test-down
   just jobs-prod-down; just jobs-dev-down; just jobs-test-down   # where running
   just prefect-down; just prefect-prod-down
   just rag-services-down                # from the checkout that owns besedy-colbert
   # Shared and run-only networks have no owning project:
   docker network rm besedy-internal besedy-prefect besedy-prod-internal \
     besedy-prod-prefect besedy-backends_default
   docker network ls --filter name=besedy   # expect no output
   ```

   Then bring the stacks back with the usual `up`/`deploy` recipes; they create
   the networks with the new names. `scripts/docker_network.sh ensure` warns
   about any shared network that still has an old `br-<id>` bridge. Finish with
   `just ingest-worker-deploy <sha>`: the ingest worker's checkout must carry
   the same `rag-services/docker-compose.yml`, or its ColBERT index updates
   render the rag network with the old options.
3. Install and start the policy:

   ```bash
   sudo install -D -m 0644 web/setup/egress/besedy-egress.nft /etc/besedy/besedy-egress.nft
   sudo install -m 0644 web/setup/egress/besedy-container-egress.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now besedy-container-egress.service
   ```

4. Verify: `just egress-check`, then web search, MCP search, sign-in, and a
   recording ingest job. Run `just egress-check` again after `sudo ufw reload`, a
   Tailscale restart (`sudo systemctl restart tailscaled`), a Docker restart,
   and a reboot.

To change the policy later, install the new file and run
`sudo systemctl reload besedy-container-egress.service`.

### Removing the earlier control

A host that ran the old control keeps its files and live rules until someone
removes them. In a maintenance window:

1. Disable and remove any `besedy-egress`, `besedy-egress-watch` and
   `besedy-egress-refresh` systemd units or timers.
2. Remove `/usr/local/bin/iptables-egress.sh` if present.
3. Inspect `DOCKER-USER` for rules whose comments contain `besedy-egress` and
   remove them.
4. Remove a leftover `BESEDY-EGRESS` chain once nothing refers to it.
5. Run `systemctl daemon-reload` and check the firewall and the application.

This is not automated on purpose: look at who owns each rule, and at their order,
before deleting.

### Rollback

`sudo systemctl disable --now besedy-container-egress.service`
deletes the table. The bridge names and the ColBERT move can stay.

## Verification

`just egress-check`, also run by `just prod-status`, sends real packets from every running
Besedy container. A blocked address must time out: a refused connection means the packet
got past the policy. The check also needs the policy's own counters to grow, because the
earlier control matched nothing while everything looked healthy.

## Assumptions and Residual Risk

- Recorded against Docker 29.0.1, Docker Compose v5.6.0, nftables 1.0.9, and
  iptables 1.8.10 (nf_tables backend).
- `br_netfilter` must stay unloaded. If it is loaded (for example by Docker
  for a network with inter-container communication disabled), traffic between
  containers on one network would also be dropped; `egress-check` fails in
  that case.
- ColBERT serves both application networks. Development and test share their
  jobs network and scheduler. Only the production jobs facade joins both the
  production application network and the production scheduler's API network.
- The unit only orders itself before `docker.service`. If the table fails to
  load at boot, containers start without the policy; `just egress-check`
  (and so `just prod-status`) fails until it is loaded. Do not enable the
  stock `nftables.service` on this host: Ubuntu's `/etc/nftables.conf` starts
  with `flush ruleset`, which would also delete this table.
- Internet egress is not allowlisted. Exfiltration over the internet is out of
  scope; restricting it would need an egress proxy.
