# gate

The gate decides who reaches what. It answers the edge's pass 1 (`GET /verify`, Traefik forwardAuth, on every
request) and serves its own pages in pass 2. It is the one place that says yes or no, so it fails closed: anything
it doesn't recognise is a 403. See `docs/architecture.md` ("Access modes", "Edge: two passes"). Fastify on Bun, no
queue; runs as uid and gid 10001 (the group that reads the agents' Accounts keys).

## Pass 1: `/verify`

1. **Who is this**, per `auth.mode`:
   - `cloudflare-access`: the `Cf-Access-Jwt-Assertion` header (or `CF_Authorization` cookie). RS256 only (`none` and
     HS* are refused, so nobody can forge one with the public key), signed by a key from
     `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, `aud` = `auth.cloudflare.audience`, `iss` = that team
     URL, not expired (30 s leeway), with an `email` claim. On the main domain, Cloudflare's
     `Cf-Access-Authenticated-User-Email` must match the token when present.
   - `cloudflare-access` with `auth.cloudflare.https` (private over HTTPS), for requests that arrived over HTTPS
     (`X-Forwarded-Proto`): Access adds no token there, so the gate signs people in itself as an OIDC client of the
     `agentlab-<name> sign-in` application (`oidc.service.ts`, `machine.ts`: authorization code with PKCE, state and
     nonce; the ID token checked against that application's keys, issuer, audience, expiry and nonce), then trusts its
     own session cookie (`__Host-agentlab_session`, encrypted and signed, per host, 12 hours). A page load without one
     is sent to sign in; anything else gets 401. `/_agentlab/oidc/callback` and `/_agentlab/oidc/logout` are answered
     here. Its secrets are files in `GATE_SECRETS`. Plain HTTP keeps the Access token until agentctl writes
     `https-live` there, then gets a 308 to HTTPS.
   - `tailscale`: `Tailscale-User-Login`, set by `tailscale serve`. Required (tagged devices have none).
   - `tinyauth`: `Remote-Email`, set by tinyauth's forwardAuth answer just before ours. Required.
   - `netbird`: no header at all. The person is found from the connection: the **last** `X-Forwarded-For` entry (the
     edge's own; the edge doesn't trust a client's) is the NetBird peer's address, `netbird.service.ts` looks it up
     in the management API's peers and users (`GET /api/peers`, `GET /api/users`, `Authorization: Token` from
     `GATE_SECRETS/netbird-token`; cached 30 s, an unknown address re-read at most every 5 s, a failed read retried
     after 2 s), and `@agentlab/platform/netbird`'s `whoIs` makes it a person: the user id pinned under
     `[auth.netbird.users]`, else the user's email if listed (owners and admins), else — only for a peer in
     `users_group`/`admins_group` — the user as a guest with no agent. Refused: an unknown address, a peer with no user
     (setup key), a service or blocked user, an expired login, a user without an email, an email pinned to another
     user; a listed-nowhere user gets the "not set up" page (403); an unreadable API gets a 503 page, never an allow.
     `X-Agentlab-Admin` is `1` for `auth.admins` and for peers in `admins_group` (covered by the proof). Each log line
     carries `gate.netbird = { peer, user, listed }`; the token is never logged. Cookies are not `Secure` (plain http).
   - `none`: everyone is `local@localhost`, an admin. Needs `GATE_ALLOW_NONE=1`.

   The `tailscale` / `tinyauth` headers are only trustworthy because pass 1 **deletes** client-sent `X-Agentlab-*` and
   `Remote-*` headers before anything else, `tailscale serve` overwrites its own, and agents can't open connections
   to the gate (nftables). The gate itself can't tell a forged header from a real one; the edge config is what keeps
   them out. For `netbird` the edge listens on the NetBird address only and the firewall admits new connections from
   the NetBird interface alone, which is what makes the source address a peer's.

2. **Where to**: the edge stamps `X-Agentlab-Site: agent | hub | coolify` (after deleting any client copy), which is
   how Tailscale and NetBird serve agents and hub on one name; any other value is a 403, and the host (lowercased, port stripped)
   must still be one of the cluster's names. Without the header the host decides (the hub on Tailscale or NetBird: the same name on
   `auth.hub_port`, via `X-Forwarded-Port` or the Host port). The pages in pass 2 need site `agent` the same way.
   - `hub_domain`: anyone who owns an agent, and admins.
   - `coolify_domain`: admins only.
   - `domain`: everyone verified. The agent: the `agentlab_view` cookie if it names an agent you may open (yours;
     admins: any only with `auth.admin_open_agents`, each open written to the admin audit log), else your only agent,
     else `gate` (the picker).
   - anything else: 403. Hostnames are always compared case-insensitively (tinyauth's CVE-2026-77560 was a
     case-sensitive host match that failed open).
3. **Onboarding.** A T3 request (any path outside `/_agentlab`) for an agent you own whose onboarding isn't done gets
   `302` to `<hub>/agents/<id>/onboarding`. The gate asks `http://agent-<id>:8790/api/onboarding` (2 s timeout); `done`
   is cached forever, not-done for 10 s, and an agent that doesn't answer is let through (a sick Accounts app must not
   lock anyone out). Admins viewing someone else's agent are never redirected.

Allowed requests get `X-Agentlab-User`, `X-Agentlab-Admin` (`0`/`1`) and `X-Agentlab-Agent` (an agent id, `gate`, or
`none` on hub/Coolify without a chosen agent). The edge copies them onto the request (`authResponseHeaders`) and pass 2
routes on `X-Agentlab-Agent`. In every signed-in mode they also get `X-Agentlab-Proof`, an HMAC over the three (two
minutes) with `session.key` in `GATE_SECRETS` (`@agentlab/platform/auth`). The gate is the only place a sign-in is checked; the
hub and Docket trust nothing but that proof, and without the key nobody gets in.

## Pass 2: pages (main domain only)

Reached through the edge, with pass 1's headers; a request without `X-Agentlab-User` gets 403. The gate's port is also
open to containers on the agent networks, so pass 2 takes the headers only with the `X-Agentlab-Proof` pass 1 made for
exactly them, as the hub does (without it, or without a session key, 403: no menu, no view cookie, no T3 pairing).
Under `auth.mode none` there is no proof (as at the hub) and the headers stand once `GATE_ALLOW_NONE=1`.

| Path                              | What                                                                                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/_agentlab/`                     | picker and switcher: your agents (current one marked), its tools (chats, accounts, browser, terminal, files), onboarding status, the hub; with `auth.admin_open_agents`, admins also see everyone's agents, grouped by owner |
| `/_agentlab/view/<id>?next=/path` | switch to an agent you may open (cookie `agentlab_view`, Secure, HttpOnly, SameSite=Lax); otherwise 403                                                                                                                      |
| `/_agentlab/view/me?next=/path`   | clear the choice                                                                                                                                                                                                             |
| anything else routed here         | the same picker (people without an agent see "no agent yet")                                                                                                                                                                 |

`next` must be a path on the same site (`/...`, never `//` or a backslash); anything else goes to `/`.

## Environment

| Variable          | Default                      |                                                                                                                                                   |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GATE_CONFIG`     | `/etc/agentlab/cluster.json` | re-read whenever it changes; a broken file keeps the last good one                                                                                |
| `GATE_PORT`       | `8080`                       |                                                                                                                                                   |
| `GATE_SECRETS`    |                              | `session.key`, the HTTPS sign-in's client and `https-live`, as agentctl writes them                                                               |
| `GATE_FROM`       | unset                        | the edge's address: the one address inside `GATE_CLUSTER` that is answered                                                                        |
| `GATE_CLUSTER`    | unset                        | the cluster's range (a CIDR); unset answers every address. A value that is no IPv4 CIDR stops the gate (exit 2)                                   |
| `GATE_ALLOW_NONE` | unset                        | must be `1` for `auth.mode = "none"`. Without it the gate refuses to start (exit 2), and denies everything if the config switches to `none` later |

`GET /health` answers `ok`.

## Who may call it

Every container on an agent network can reach the gate's port, and `/verify` trusts the identity headers it is sent
(`Tailscale-User-Login`, `Remote-Email`, NetBird's last `X-Forwarded-For`), so an answer to such a container would be a
genuine proof for any person. The threat is the containers on the cluster's own networks (companions, file sidecars and
the agents), so a request from **inside the cluster's range** (`GATE_CLUSTER`, the compose sets `10.207.0.0/16`) is
answered only when its socket address is the edge's (`GATE_FROM`, its fixed address on `agentlab-edge`, `10.207.0.2`);
any other address in the range is a 403, logged as denied, before any rule runs. Loopback (the container's own health
check) and addresses outside the range are answered: on a Coolify deploy the core stack is also on Coolify's own network
for it, outside the range, which holds the core services alone, and the edge may reach the gate from there. IPv4-mapped
IPv6 forms are read as the IPv4 address. Without `GATE_CLUSTER` (a compose not yet applied) every address is answered
and the gate warns at start. The gate is named `gate` on the edge network alone: `agentctl apply` joins it to each agent
network without that alias, so the edge never calls it from its agent-network address.

## Files

Uses: `@agentlab/platform`: `cluster` (cluster.json, last good copy kept), `auth` (signs `X-Agentlab-Proof`; Fernet
for the cookies), `log`; `@agentlab/core` (`accounts.onboarding`). JWTs are checked with `jose` (RS256
only), the HTTPS sign-in is an XState machine (`machine.ts`).

| File                                         | What                                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `src/entry/gate.ts`                          | the environment above; the one place the services are put together                       |
| `src/features/sessions/controller.ts`        | the Fastify routes: `/health`, `/verify` (any method), pages (GET/HEAD, else 405)        |
| `src/features/sessions/edge.service.ts`      | `GATE_FROM`, `GATE_CLUSTER`: which socket addresses are answered                         |
| `src/features/sessions/service.ts`           | pass 1 and pass 2: who, which agent, the proof; the `hook` and `published` modes         |
| `src/features/sessions/config.service.ts`    | cluster.json re-read on change; `utils/config.ts` says hosts, sites, who may open what   |
| `src/features/sessions/tokens.service.ts`    | Cloudflare Access tokens; signing keys cached, refetched for an unknown kid every 30 s   |
| `src/features/sessions/oidc.service.ts`      | the HTTPS sign-in (code flow + PKCE, state, nonce), its cookies; `secrets.service.ts`    |
| `src/features/sessions/onboarding.client.ts` | onboarding state: done kept, not done for 10 s, unreachable counts as done               |
| `src/features/sessions/page.ts`              | the picker, denied and sign-in-failed pages                                              |
| `src/features/pairing/gate.client.ts`        | "Open T3": the agent's Accounts app signs a browser in to T3 (`accounts.browserSession`) |

Two modes beyond the signed-in domains are off until the cluster turns them on: `hook` (site `hook` on `hooks_domain`:
no person, `X-Agentlab-Hook: github|linear|local` and a proof naming it, 404 for anything else; `local` is the hub's
relay for agentlab-local, which the edge routes only on its exact `/local` paths) and `published` (site
`published` with `publish_via_gate`: served as the first agent's owner).

## From the Python gate

Nothing on disk changed: `GATE_SECRETS` keeps its files as agentctl writes them, and `__Host-agentlab_session` /
`__Host-agentlab_oidc` stay Fernet tokens under the same derived keys (`agentlab session v1`, `agentlab pending v1`)
with the same JSON. A browser signed in by the Python gate stays signed in, and a sign-in it started finishes here.
`tests/backend/sessions/unit/python.test.ts` checks this against cookies the Python gate minted
(`tests/backend/sessions/fixtures/migrate/python/`);
`tests/platform/auth/unit/fernet.test.ts` checks the Fernet bytes.

Tests: `TESTS=tests/backend/sessions scripts/check.sh tests`, and `tests/backend/gate`.
