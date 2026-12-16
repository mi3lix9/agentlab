# The hub's design system

The hub is built only from this system. Read this before you touch `src/` or `packages/ui`. The living gallery is
`/design` (source: `src/features/design/screens/Design.tsx`); the kit's own rules are `DESIGN.md` in liquid-glass-ui
(`node_modules/liquid-glass-ui-sdk/DESIGN.md`).

## Where each piece lives

| Layer              | Where                                                  | What                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundations        | kit `src/tokens/tokens.stylex.ts`                      | colour roles, glass, space, radius, type, motion, layers, media, sizes                                                                                                                                                                                                                             |
| Hub palette        | `packages/ui/src/theme.ts`                             | the kit's colour roles filled with the hub's values (light, dark, Increase Contrast); agent hues, chat app colours                                                                                                                                                                                 |
| Generic components | kit `src/components/`                                  | Group, GroupHeader, Footnote, Row, SwitchRow, SwipeRow, Tile, Avatar, Status, Count, ChipGroup, SegmentedControl, Button, Sheet, Toaster, EmptyState, Skeleton, CommandPalette, TabBar, TopBar, KeyboardToolbar, SplitView, Menu, ConfirmDialog                                                    |
| Hub patterns       | `packages/ui/src/` (`@agentlab/ui`)                    | Screen and chrome (bars, tabs, sidebar), LiveCard, QuickActions, ChipMenu, FormSheet, fields, marks (agent, person, chat app), layout (Stack, Inline, Text, Mono, Kbd), feedback (`say`), targets (`page`, `link`, `press`), the hooks every screen shares (useMedia, useNow, useEvent, useFolded) |
| Feature parts      | `src/features/*/components/`, `src/shared/components/` | parts that know one feature's data (the issue board and cards, the editor, the inbox row) or the app's (DecisionCard, Markdown, AppTile): styled like the design system, composed of it                                                                                                            |
| Screens            | `src/features/*/screens/`, `src/app/shell/`            | compose `@agentlab/ui` only: no StyleX, no kit imports, no React Query                                                                                                                                                                                                                             |

**Kit or hub?** A part goes in the kit when any app could use it unchanged and it names nothing of the hub (a row, a
sheet, a palette, a swipe). It stays in `packages/ui` when it knows hub words but no feature's data: agents, people,
chat apps as marks. A part that reads one feature's data lives in that feature's `components/`. `packages/ui`'s
`index.ts` is the one door: screens import from `@agentlab/ui`, nothing else.

## Foundations

- **Colour = meaning.** `accent` is the one thing you can do next; `ok` / `warn` / `bad` / `info` are states;
  everything else is grey (`fg`, `muted`, `faint`, `line`). Never colour for decoration. Each role has a soft fill
  for tinted backgrounds and a `…Fill` for solid ones with `onAccent` text. Agents keep their hue (`AGENT_HUES`),
  chat apps their brand colour, only on their own mark.
- **Type**: `largeTitle`, `title`, `section`, `headline`, `body`, `subhead`, `groupHeader`, `footnote`, through `Text
variant`. Phone sizes are iOS's; desktop is denser. Mono (`<Mono>`) is for identifiers only (ENG-42, a SHA).
- **Space**: a 4-pt grid in eight steps: `xs` 4, `md` 8, `lg` 12, `xl` 16, `xxl` 20, `xxxl` 24, `huge` 32, `giant` 44. `xxs` 2 and `sm` 6 are half-steps inside controls only. Screens never set space: `Stack gap` / `Inline gap` do.
- **Radii**: `tile` 7, `xs` 6, `sm` 10, `md` 14 (groups, cards), `lg` 20, `menu` 24, `sheet` 34, `pill`.
- **Glass**: at most three glass surfaces on screen (tab bar, the bar's back control, one actions capsule), never one
  glass layer over another. Sheets, the palette, toasts and menus are solid. Reduce Transparency makes all glass solid.
- **Motion**: `quick` 120 ms (presses), `base` 200 ms (rows, switches), `slow` 320 ms (sheets, pages); springs for
  sheets and the tab bar. Every duration is 0 under Reduce Motion; nothing loops but a running status.
- **Layers**: `edge` 15 < `bar` 20 < `float` 30 < `sheet` 40. Nothing invents its own z-index.
- **Breakpoint**: one, 900 px. Below it a phone (tab bar, sheets, cards); above it a desktop (sidebar, split views,
  keys).
- **Desktop width**: a screen sits in a 1280 px column with a gutter that grows with the window, and the bar's
  actions end where the content does. `Screen width="wide"` fills the window (a board, whose columns scroll sideways
  to the window's edge); `width="readable"` keeps settings and forms to 800 px. `Tiles` puts cards or groups side by
  side; `Split` sets a code beside its steps. On a phone all three stand in one column, as before.
- **Sheets on a desktop** are centred dialogs sized to what they hold (`FormSheet` 480, `PickerSheet` 480,
  `PageSheet` 720): title and close in the header, Cancel and the primary at the footer's end, Enter submits, Escape
  closes. The iOS sheet with its grabber is a phone's only.
- **Touch**: every target is at least 44 pt on a phone (`size.touch`), 32 px on a desktop.

## Inside T3 (embed mode)

The hub framed by the T3 desktop (`?embed=t3`) is T3's, not ours: one theme layer, in `packages/ui/src/theme.ts`
(`createTheme` over the kit's own roles, built from T3's `--t3-*` tokens, each with T3's default as fallback), put on
`<html>` by `startEmbed` (`packages/ui/src/embed.ts`). Nothing else overrides a colour or a size for T3.

- No shell chrome of its own: T3 has the sidebar and its header, so there is no tab bar, nav or large title; a
  `Screen` keeps a visually hidden `h1` and shows only its actions, in a row as high as T3's thread header
  (`EmbedBar`). The status line sits in that row on a wide window, under it on a phone.
- `Group` draws T3's section: a 16 px semibold title over a bordered, rounded group with hairlines between rows.
- The page uses T3's own margins and widths (896 / 1152) and its type ramp (14 px body) following T3's interface font
  size (`--t3-scale`); the kit's glass is switched off (popovers are solid, as T3's).
- A link that leaves the hub goes through the bridge (`openOutside`): T3 opens it, never a window of the frame.

## Patterns

- **Card or row.** A row is a thing you open (an agent, an issue). A card is a thing you act on where it is (a decision
  with Send, a live run). If it has no action of its own, it is a row.
- **One primary action per screen.** At most one filled button; the rest are gray or plain. A list of decisions
  is the exception: each card's Send is that card's one primary.
- **Text budget.** A title is one line (≤ 40 characters), a detail one line (≤ 60), a footnote two sentences. If it
  needs more, it is a page.
- **Controls sit at the end of their row.** A switch is a `SwitchRow`, a choice a `ChipMenu` in `trailing`, a short
  value a `TextField` in `trailing`. A label above a control is a form, and forms live in sheets (`FormSheet`).
- **A form's own controls.** Several lines to type are an `AreaField` (a padded well that grows from two lines) with a
  `FieldNote` under it, red when it says what is wrong; one pick from up to five short choices is a stretched
  `SegmentedControl` under a `GroupHeader`, not a chip.
- **Advanced goes last.** Destructive and rarely used actions are the last group, titled "Advanced", each behind a
  `ConfirmDialog` that says what will happen.
- **Every list has four states.** Loading: `SkeletonRows` in the list's shape, never a spinner page. Empty:
  `EmptyState` with an icon, what will show here, and the one thing to do. Error: `sayError` toast plus the last data
  kept on screen. Keyboard open: the tab bar leaves, the field's sheet rides above the keyboard with a
  `KeyboardToolbar`.
- **Optimistic, with undo.** A change shows at once and says so in a toast with Undo (`say(text, { undo })`); a failure
  puts it back and says why. A toast has one action: Undo when the change can be undone, otherwise the next step
  ("Open").
- **A closing sheet never eats a tap.** The moment a sheet, dialog or palette starts closing, a tap anywhere reaches the
  page (the kit's `backdrop.dim`); `tests/web/app/e2e/shell.spec.ts` checks it in Chromium and WebKit.
- **Copy.** Plain words, sentence case, no jargon or internal names. Say what happened ("Moved to Done"), not that
  something succeeded. Buttons are verbs ("Send", "Decline", "Change…"); an ellipsis means more input follows.

## What enforces it

- `bun run lint:web` (`.oxlintrc.web.json` overrides): screens and the shell import neither the kit, `@ui-sdk/*`,
  StyleX nor React Query; `packages/ui` and the `components/` folders import no screens, no app and no API hooks;
  `utils/` and `api/` import no UI. The lint plugin (`scripts/lint/agentlab-plugin.ts`): the web app imports only
  `@agentlab/ui` and `@agentlab/core`, a feature reaches another only through its `index.ts`, its `utils/` stay
  inside it, `shared/` imports no feature, and nothing outside `packages/ui` writes a style, class name or colour.
- `tests/web/app/unit/architecture.test.ts` ("the design system"): no inline styles, class names, px, font sizes or families in
  screens; no raw colour outside `theme.ts`; no `<label>` or bare `<Switch>` and no control right after a label; at
  most one filled button per screen; `<Mono>` only around identifiers; motion only in the design system and the
  `components/` folders; every `@agentlab/ui` export used.
- `tests/ui/theme/unit/theme.test.ts`: every text role reaches 4.5:1 on every surface in light, dark and Increase Contrast;
  Increase Contrast is always stronger.
- `tests/web/design/e2e/design.spec.ts`: screenshots of `/design` at 390 and 1440, light and dark, compared on every
  run.
- `tests/web/<area>/e2e/*.spec.ts` (needs, docket, agents, companion, channels, system, shell, screens): every screen's
  flows, on a phone and a desktop, Chromium and (`@webkit`, `@keyboard`) WebKit.
- `tests/web/overview/e2e/phone-perf/`: frame times, long tasks, tap latency, glass count and first-route size, before and after.
