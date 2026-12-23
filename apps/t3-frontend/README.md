# T3 frontend: Agentlab inside T3 desktop

T3 Code's desktop app can load a custom frontend (View → Use Custom Frontend…). This is T3's own web app (`apps/web` at a
release tag) with Agentlab added natively: an **Agentlab** group in the sidebar (Needs you with its count, Docket,
Agents, Companions, System; People is reached from Companions), the same pages as command palette entries, and a chip on a thread the hub knows
(its Docket issue or companion task). The pages themselves are the hub's, in a frame (`?embed=t3`), so every hub feature
works at once and stays in step with the hub.

It is an overlay, never a fork: files copied into T3's tree plus a few tiny patches, built for the tag the installed
desktop app runs.

```
apps/t3-frontend/
  overlay/apps/web/src/   new files, copied into T3's web app (agentlab/ and routes/_chat.agentlab.$.tsx)
  overlay/apps/web/vite/  what the build adds to T3's Vite config (the startup chunk)
  patches/*.patch         the edits to T3's own files (git apply), in name order
  build.ts                fetches T3 at a tag, applies overlay and patches, builds in a pinned node image
```

The overlay follows T3's conventions (`~/` imports, its UI kit and its lint rules), not agentlab's, so oxlint skips
`overlay/` (`.oxlintrc.json`) and arch-check skips the app. `bridge.logic.ts` has no T3 imports and is tested in
`tests/t3-frontend`.

## Reaching it

The desktop accepts a frontend address only when its hostname is private (a tailnet or `.lan` name, or a private IP
literal) and fetches it without cookies, so the hub's card gives the address that fits the access method: the tailnet
name over `tailscale serve` (Tailscale), the machine's NetBird IP (NetBird), `http://10.207.0.2` over the Cloudflare
One client (Cloudflare's private network, `[hub] t3_frontend_warp = true`), or the published port. A public name
(Cloudflare's public network, tinyauth) is not served. `docs/architecture.md`, "The T3 desktop frontend", has the table
and what each mode sets up.

Over Cloudflare's private network the address is plain http on port 80 on purpose. The client encrypts it, and port 80
is the only port where Cloudflare Access adds its signed `Cf-Access-Jwt-Assertion` to every request without Gateway
decrypting TLS; the gate checks that token and never redirects. The overlay's Agentlab pages are frames of the hub, and
a frame inside `t3code://app` can't send the hub's SameSite=Lax sign-in cookie, so `/agentlab.json` gives the hub its own
private address too (`http://10.207.253.2`, the same port and the same token). Both are IP literals because the
desktop's resolver often can't resolve a private name.

## Build

```sh
bun apps/t3-frontend/build.ts --tag v0.1.17 --out /path/to/frontend
```

It shallow-fetches `https://github.com/pingdotgg/t3code` at the tag into the cache (`~/.cache/agentlab/t3-frontend`,
`--cache` moves it), copies the overlay in, applies the patches (a patch that does not apply is named with git's words
on the hunk), then installs and builds `apps/web` with T3's own toolchain (pnpm and Vite+) in a `node` image of the
version T3 pins, so the host needs only git and docker. The output has `index.html` at its root and origin-relative
asset URLs; the path and a content hash are printed. A build is cached by the tag and the overlay's hash, and only one
runs at a time (it uses up to 8 GB of memory in its container).

The server that serves the folder adds `/agentlab.json` (`{ "hub": "<hub origin>", "version": "…" }`); the build holds no
address. Without it, or with the hub down, the Agentlab group says "Agentlab hub not reachable" (its tooltip says why: a timeout, an HTTP status, a network error) and nothing else changes. The page never fetches the hub across origins: the Needs-you count and a thread's chip are read from the frontend server's own `/agentlab/nav` and `/agentlab/thread`, which ask the hub (Chromium blocks a fetch from `t3code://app` to a private address); the frames are navigations and are not affected. One missed poll does not say it: three in a row over 20 s do, polls then retry every 5 s (15 s once down), and window focus, coming back online or any answer clears it.

## Fast to start

The desktop reads every file from this server over the network, each signed for its own request, never cached and a few at
a time, at every start. So the build differs from T3's own, whose server is on the same machine:

- What the first screen runs is one chunk (`startup`, and `startup-base` for what the book preview shares), asked for
  with index.html's first script, instead of about 140 files in several rounds (`vite/agentlabStartup.ts`).
- No source maps, and each text file has a `.br` and a `.gz` beside it. The server sends the one the desktop accepts and
  signs the file's own hash, which is what the desktop checks.
- The hub's page is one frame beside the chats (`AgentlabHost`), loaded a few seconds after T3 starts and kept: opening
  Agentlab shows it at once, and leaving hides it.

## Update to a new T3 tag

The tag is `v` and the installed desktop app's version (About T3 Code).

1. `bun apps/t3-frontend/build.ts --tag <tag> --check` applies only the patches. If one fails, it names the patch and hunk.
2. Fix it: check out the tag, make the same edit by hand in T3's file, `git diff -- <file> > patches/<n>-<name>.patch`
   (keep each patch to the few lines it needs; the logic belongs in `overlay/`).
3. Build, open the output in T3 desktop, and look at the sidebar group, a page, the palette and a thread's chip.

## What the patches touch

| Patch                        | T3 file                                  | Edit                                             |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------ |
| `0001-sidebar-group.patch`   | `components/sidebar/SidebarChrome.tsx`   | renders `<AgentlabSidebarGroup />` in the footer |
|                              | `components/sidebar/mainAppLocation.ts`  | `/agentlab…` is a utility page (shows Back)      |
| `0002-command-palette.patch` | `components/CommandPalette.tsx`          | adds the five "Agentlab: …" actions              |
| `0003-thread-chip.patch`     | `components/chat/ThreadDetailsPanel.tsx` | renders `<AgentlabThreadChip />` under issues    |
| `0004-startup-chunk.patch`   | `vite.config.ts`                         | adds the startup chunk's group and plugin        |
| `0005-agentlab-host.patch`   | `routes/_chat.tsx`                       | renders `<AgentlabHost />` beside the page       |

The route `/_chat/agentlab/$` is a new file; the route tree is generated at build. Desktop keeps hash routing, so an
Agentlab page is `#/agentlab/docket/NZ-7` and reloads and Back/Forward return to it.

## Bridge contract (T3 ↔ hub frame)

The frame loads `<hub><path>?embed=t3`. Messages are checked both ways: T3 accepts only the hub's origin from the frame's
window, and posts only to the hub's origin.

Hub → T3 (`{ source: 'agentlab', type, … }`):

| type          | fields                                 | T3 does                                                                                                                           |
| ------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ready`       | —                                      | sends the theme (and `go` if the route moved meanwhile)                                                                           |
| `navigate`    | `path` (`/docket/NZ-7?x=1`)            | pushes the T3 route `/agentlab/<path>`, so Back, Forward and reload work                                                          |
| `open-thread` | `threadId`, `environmentId?`, `t3Url?` | opens the thread natively; environment: `environmentId`, else the one whose URL matches `t3Url`, else the primary, else the first |
| `title`       | `title`                                | the page header and the window title                                                                                              |
| `badge`       | `count`                                | the Needs-you count in the sidebar                                                                                                |
| `shown`       | —                                      | the hub has drawn the page in T3's look: the frame fades in over T3's skeleton (a timer reveals it if this never comes)           |
| `open-url`    | `url` (http/https)                     | opens the link in the system browser (a framed page can't open a window)                                                          |

T3 → hub (`{ source: 't3', type, … }`): `theme` (`scheme: 'light' | 'dark'` and `tokens`, on `ready` and on every
change of T3's theme, colours, radius or font size) and `go` (`path`, when the route changed without the frame: sidebar,
palette, Back, Forward).

`tokens` are T3's resolved values (`THEME_SOURCES` in `bridge.logic.ts` names the T3 variable each is read from; the
names and their checks are `T3_TOKENS` in `@agentlab/core/embed-rules`): colours, `radius`, `controlRadius`, `topbar`,
`gutter`, the two font stacks and `scale` (T3's interface font size over 16 px). The hub sets them as `--t3-<name>` on
`<html>` and draws every part from them, in embed mode only (`packages/ui/src/theme.ts`, "embed theme").

Until the hub says `shown`, the frame is transparent over a skeleton in T3's own `Skeleton`, so the page area never
flashes white.

Calls T3 makes to the hub itself (cross-origin, `credentials: 'omit'`; the hub knows the desktop by its network identity):

- `GET <hub>/api/nav` → `{ attention }`: the Needs-you count, every 60 s, on window focus and when the network is back.
- `GET <hub>/api/t3/thread?thread=<threadId>` → `{ docket?: { key, title, path }, task?: { title, path } }` or 404: the chip.
