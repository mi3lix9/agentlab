import * as stylex from '@stylexjs/stylex';
import { LargeTitle } from 'liquid-glass-ui-sdk';
import { colors, font, media, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import {
  Fragment,
  isValidElement,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import { embedOn } from './embed';
import type { RowAction } from './RowMenu';

/** One of a screen's own items in the bar's one ••• menu: its other actions, and its primary one for phones too. */
type ScreenMenuItem = RowAction;

/** How wide a screen runs on a desktop: `wide` fills the window (a board), `readable` keeps a form or long text to a
 * line length; the rest sit in a roomy column. Phones are always the full width. */
export type ScreenWidth = 'wide' | 'readable';

/** What a screen tells the bars: its title, where back goes, its actions (at most two, the first primary), its own
 * items for the ••• menu and its width, which the bars' actions line up with. */
export interface BarConfig {
  title: string;
  back?: { label: string; to: string };
  actions?: ReactNode;
  menu?: ScreenMenuItem[];
  width?: ScreenWidth;
}

interface BarSlot {
  set: (bar: BarConfig) => void;
  largeTitle: RefObject<HTMLHeadingElement | null>;
}

export const BarContext = createContext<BarSlot | null>(null);

// the screen's actions and menu items as it last drew them, and the bars that show them
let shownActions: ReactNode = null;
let shownMenu: readonly ScreenMenuItem[] = [];
// in T3's frame, a screen with a bar of its own shows its status line there
let shownStatus: ReactNode = null;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const readActions = () => shownActions;
const readMenu = () => shownMenu;
const readStatus = () => shownStatus;
const NO_MENU: ScreenMenuItem[] = [];

/** The current screen's status line, for T3's frame bar. */
export function useScreenStatus() {
  return useSyncExternalStore(subscribe, readStatus);
}

/** The current screen's actions, in the bar. */
function ScreenActions() {
  return useSyncExternalStore(subscribe, readActions);
}

/** The current screen's own items, first in the bar's ••• menu (empty when it has none). */
export function useScreenMenu() {
  return useSyncExternalStore(subscribe, readMenu);
}

const styles = stylex.create({
  screen: { display: 'grid', alignContent: 'start', gap: { default: 26, [media.desktop]: space.huge }, minWidth: 0 },
  // the title wraps anywhere (it is inherited): a long name with no space in it, 'owner/repo#15:', never widens a phone's page
  head: { display: 'grid', gap: space.sm, minWidth: 0, overflowWrap: 'anywhere' },
  // whose page it is, above its title, as a contact's picture sits above their name
  mark: { display: 'flex', marginBottom: space.xs },
  // the row's left edge clips the gap before the first part of each line, which is where a part's dot hangs
  statusClip: { overflowX: 'clip', marginTop: -6, color: colors.muted, fontFamily: font.sans, fontSize: type.subhead },
  status: {
    display: 'flex',
    alignItems: 'center',
    rowGap: space.md,
    flexWrap: 'wrap',
    marginInlineStart: `calc(${space.xl} * -1)`,
  },
  // every part has its line's gap before it; a StatusPart's dot hangs in the middle of it
  cell: {
    display: 'inline-flex',
    alignItems: 'center',
    marginInlineStart: space.xl,
    minWidth: 0,
    position: 'relative',
  },
  dot: {
    '::before': {
      content: '"·"',
      position: 'absolute',
      insetInlineStart: `calc(${space.xl} / -2)`,
      transform: 'translateX(-50%)',
    },
  },
  // an inline title: the phone's bar shows it small and centred; a desktop, which has no bar title, over the page
  inline: {
    margin: 0,
    textAlign: 'center',
    fontFamily: font.sans,
    fontSize: type.headline,
    fontWeight: 600,
    position: { default: 'absolute', [media.desktop]: 'static' },
    width: { default: 1, [media.desktop]: 'auto' },
    height: { default: 1, [media.desktop]: 'auto' },
    overflow: { default: 'hidden', [media.desktop]: 'visible' },
    clipPath: { default: 'inset(50%)', [media.desktop]: 'none' },
    whiteSpace: 'nowrap',
  },
  inlineScreen: { gap: { default: space.xxxl, [media.desktop]: space.xxl } },
  // in T3's frame the page's title is T3's header (the title the screen tells the bars): only a name for the page's
  // landmark stays, hidden, and the status line sits first
  embedScreen: { gap: space.xxxl },
  hidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  embedHead: { display: 'flex', alignItems: 'center', gap: space.md, minWidth: 0 },
  embedStatus: { marginTop: 0 },
  // in the bar the status line is one line that fades out where the actions begin
  barStatus: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    whiteSpace: 'nowrap',
    maskImage: 'linear-gradient(to right, black calc(100% - 24px), transparent)',
  },
  barLine: { flexWrap: 'nowrap' },
  // a part keeps its width: the line is cut at its end, parts never overlap
  keep: { flexShrink: 0 },
});

/** A later part of a screen's status line, after a dot: Live · Slack. The screen draws the dot (statusParts), and a
 * line that wraps never starts or ends on one. */
export const StatusPart = ({ children }: { children: ReactNode }) => <span>{children}</span>;

// the status line's parts with the fragments opened
function flatParts(node: ReactNode): ReactNode[] {
  if (Array.isArray(node)) return node.flatMap(flatParts);
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) return flatParts(node.props.children);
  return node === null || node === undefined || typeof node === 'boolean' ? [] : [node];
}

function statusParts(status: ReactNode, oneLine = false): ReactNode[] {
  return flatParts(status).map((part, i) => (
    <span
      key={i}
      {...stylex.props(
        styles.cell,
        oneLine && styles.keep,
        isValidElement(part) && part.type === StatusPart && styles.dot,
      )}
    >
      {part}
    </span>
  ));
}

/**
 * One screen: a large title the bar collapses as you scroll, one quiet status line under it (never a sentence), then
 * its groups, spaced as Settings spaces them. `actions` go in the bar: one glass capsule, at most two buttons.
 * `inline`: the title stays small in the bar (an issue's key), and the page's own heading comes first.
 */
export function Screen({
  title,
  status,
  back,
  actions,
  menu = NO_MENU,
  mark,
  inline,
  width,
  children,
}: BarConfig & { status?: ReactNode; mark?: ReactNode; inline?: boolean; children: ReactNode }) {
  const slot = useContext(BarContext);
  const own = useRef<HTMLHeadingElement>(null);
  const set = slot?.set;
  const hasActions = actions !== undefined && actions !== null && actions !== false;
  // T3's frame has a bar when the screen has a back, actions or items of its own; the status line sits in it, on the
  // actions' row, so there is never a row of actions alone
  const inBar = embedOn() && (!!back || hasActions || menu.length > 0);
  const statusLine =
    embedOn() && status && !inline ? (
      <div {...stylex.props(styles.statusClip, styles.embedStatus, inBar && styles.barStatus)}>
        <div {...stylex.props(styles.status, inBar && styles.barLine)}>{statusParts(status, inBar)}</div>
      </div>
    ) : null;
  const barStatus = inBar ? statusLine : null;
  // the bar reads these from the store, so a screen drawing new ones never redraws the shell (and so itself)
  useLayoutEffect(() => {
    if (shownActions === actions && shownMenu === menu && shownStatus === barStatus) return;
    shownActions = actions;
    shownMenu = menu;
    shownStatus = barStatus;
    for (const l of listeners) l();
  });
  // a screen gone takes its items with it
  useLayoutEffect(
    () => () => {
      shownActions = null;
      shownMenu = NO_MENU;
      shownStatus = null;
      for (const l of listeners) l();
    },
    [],
  );
  useLayoutEffect(() => {
    set?.({ title, back, actions: hasActions ? <ScreenActions /> : undefined, width });
  }, [set, title, back?.label, back?.to, hasActions, width]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    document.title = `${title} · Agents`;
  }, [title]);
  if (embedOn())
    return (
      <article aria-labelledby="screen-title" {...stylex.props(styles.screen, styles.embedScreen)}>
        <h1 id="screen-title" {...stylex.props(styles.hidden)}>
          {title}
        </h1>
        {statusLine && !inBar && <header {...stylex.props(styles.embedHead)}>{statusLine}</header>}
        {children}
      </article>
    );
  // with no large title in the page, the bar shows its own from the start
  if (inline)
    return (
      <article aria-labelledby="screen-title" {...stylex.props(styles.screen, styles.inlineScreen)}>
        <h1 id="screen-title" {...stylex.props(styles.inline)}>
          {title}
        </h1>
        {children}
      </article>
    );
  return (
    <article aria-labelledby="screen-title" {...stylex.props(styles.screen)}>
      <header {...stylex.props(styles.head)}>
        {mark && <div {...stylex.props(styles.mark)}>{mark}</div>}
        <LargeTitle ref={slot?.largeTitle ?? own} id="screen-title">
          {title}
        </LargeTitle>
        {status && (
          <div {...stylex.props(styles.statusClip)}>
            <div {...stylex.props(styles.status)}>{statusParts(status)}</div>
          </div>
        )}
      </header>
      {children}
    </article>
  );
}
