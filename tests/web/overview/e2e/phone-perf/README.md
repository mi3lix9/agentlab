# Phone perf harness

`measure.ts` measures a running hub as an iPhone (390x844 @3x, touch, Safari UA): rAF frame times during each
configured gesture (sheet open/close, tab bar switches, scrolling a list), a tap 80 ms into a sheet's animation, the
glass on screen per route, cold loads on slow and fast 4G, and the gzip JS a route's first render needs. Chromium runs
with CPU 4x throttling (long tasks and Event Timing too); WebKit runs unthrottled, rAF gaps over 50 ms standing in.

Playwright is not installed here: install `playwright@1.65.2` (its browsers chromium-1255 and webkit-2388 are the ones
in `~/.cache/ms-playwright`) in a scratch folder and run from there, one browser at a time under a memory cap:

```sh
mkdir -p /tmp/pw && cd /tmp/pw && echo '{"type":"module","dependencies":{"playwright":"1.65.2"}}' > package.json \
  && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 bun install
sudo systemd-run --quiet --wait --collect --pipe -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=1800 \
  -E PATH=$(dirname $(which bun)):/usr/bin:/bin -E HOME=$HOME -E PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright \
  --working-directory=/tmp/pw $(which bun) <repo>/tests/web/overview/e2e/phone-perf/measure.ts \
  --base http://127.0.0.1:7989 --config <repo>/tests/web/overview/e2e/phone-perf/hub-config.json --out /tmp/pw/after \
  [--dist <built dist folder>] [--runs 3] [--load-runs 3] [--browsers chromium,webkit] [--parts gestures,load] [--routes /,/docket]
```

It writes `<out>.json` (every run) and `<out>.md` (medians). Node 18 is too old for Playwright; use Bun.

Configs: `classic-config.json` (the classic hub, built from before it was replaced) and `hub-config.json`, which
expects these hooks in the hub:
`[data-perf=tab]` tab bar items, `[data-perf=open-sheet]` / `[data-perf=sheet]` / `[data-perf=close-sheet]`,
`[data-perf=tap-target]` (tapped while the sheet closes; its effect counts once it gets `aria-selected=true` or
`data-selected`, or the URL becomes `/agents`) and `[data-perf=list]` (the scroller; use `"window"` if the page
itself scrolls). Gesture types: `sheet`, `tabs`, `scroll`, `tap` (`during`: `close` or `open`, `delayMs`, `effect`:
any of `{url}`, `{selected:true}`, `{visible:sel}`, `{gone:sel}`). `close` is `{selector}` or `{key:"Escape"}`.
Scroll-edge blur bands are found as backdrop-filter children of a fixed `aria-hidden` parent; set `"scrollEdge"` to a
selector to override.
