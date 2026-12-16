import * as stylex from '@stylexjs/stylex';
import {
  BackButton,
  backdrop,
  Button,
  Icon,
  Menu,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  ScrollEdge,
  Sidebar,
  SidebarHeader,
  SidebarItem,
  SidebarLabel,
  SidebarNav,
  TabBar,
  TabBarItem,
  Toaster,
  Toolbar,
  ToolbarButton,
  ToolbarGroup,
  TopBar,
} from 'liquid-glass-ui-sdk';
import { colors, font, layer, media, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { CSSProperties, MouseEvent, ReactNode, RefObject } from 'react';
import { Link } from 'react-router';
import { page, t3 } from './page.stylex';
import { MenuActions } from './RowMenu';
import { useScreenMenu, useScreenStatus, type ScreenWidth } from './Screen';

// The frame. Glass floats over solid content and never more than three surfaces at once (DESIGN.md): on a phone
// the back circle, one capsule of actions and the tab bar; on a desktop the sidebar, the back capsule and the
// actions capsule. Sheets, the palette and toasts are solid.

const styles = stylex.create({
  main: {
    minWidth: 0,
    minHeight: '100dvh',
    boxSizing: 'border-box',
    paddingTop: { default: 'calc(env(safe-area-inset-top) + 56px)', [media.desktop]: 72 },
    paddingBottom: { default: 'calc(env(safe-area-inset-bottom) + 112px)', [media.desktop]: 64 },
    paddingInlineStart: {
      default: `max(${space.xl}, env(safe-area-inset-left))`,
      [media.desktop]: `calc(${page.sidebar} + ${page.gutter})`,
    },
    paddingInlineEnd: { default: `max(${space.xl}, env(safe-area-inset-right))`, [media.desktop]: page.gutter },
  },
  // framed by T3's desktop: T3's own page margins (a page there is 20px in from the side, 24 from T3's `sm` up)
  bare: {
    minHeight: 0,
    paddingTop: space.xxxl,
    paddingBottom: 48,
    paddingInlineStart: { default: space.xxl, [t3.sm]: space.xxxl },
    paddingInlineEnd: { default: space.xxl, [t3.sm]: space.xxxl },
  },
  // the page's column in T3's frame: T3's wide page (72rem), its reading width (56rem) for a form
  bareInner: { maxWidth: { default: null, [media.desktop]: 1152 } },
  bareReadable: { maxWidth: { default: null, [media.desktop]: 896 } },
  // T3's page header is 52px (its --workspace-topbar-height, which the frame sends); the hub's row sits under it
  embedBar: {
    position: 'sticky',
    top: 0,
    zIndex: layer.bar,
    display: 'flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    minHeight: 'var(--t3-topbar, 52px)',
    paddingInlineStart: { default: space.xxl, [t3.sm]: space.xxxl },
    paddingInlineEnd: { default: space.xxl, [t3.sm]: space.xxxl },
    backgroundColor: colors.bg,
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  embedRow: { display: 'flex', alignItems: 'center', gap: space.md, width: '100%', minWidth: 0 },
  embedActions: { display: 'flex', alignItems: 'center', flexShrink: 0, gap: space.sm, marginInlineStart: 'auto' },
  // room for the live pin over the tab bar
  pinned: { paddingBottom: { default: 'calc(env(safe-area-inset-bottom) + 172px)', [media.desktop]: 64 } },
  // the page's column, and the desktop bar's row over it: the same width, so the actions end where the content does
  inner: { maxWidth: { default: null, [media.desktop]: 1280 }, marginInline: 'auto', minWidth: 0 },
  wide: { maxWidth: { default: null, [media.desktop]: 'none' } },
  readable: { maxWidth: { default: null, [media.desktop]: 800 } },
  lost: {
    position: 'fixed',
    zIndex: layer.toast,
    top: { default: 'calc(env(safe-area-inset-top) + 8px)', [media.desktop]: space.lg },
    left: '50%',
    transform: 'translateX(-50%)',
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderRadius: 999,
    backgroundColor: colors.warnSoft,
    color: colors.warn,
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 600,
    pointerEvents: 'none',
  },
  // the tab bar along the foot, out of the way while a keyboard or a sheet is up
  foot: {
    position: 'fixed',
    zIndex: layer.bar,
    left: 0,
    right: 0,
    bottom: 'calc(env(safe-area-inset-bottom) + 10px)',
    display: { default: 'flex', [media.desktop]: 'none' },
    justifyContent: 'center',
    paddingInline: space.md,
    pointerEvents: 'none',
    transitionProperty: 'transform, opacity, visibility',
    transitionDuration: '180ms',
    transitionTimingFunction: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  },
  footAway: { transform: 'translateY(28px)', opacity: 0, visibility: 'hidden' },
  tabs: { pointerEvents: 'auto' },
  // under 380 px the labels don't fit: icons alone, their names still read out
  tabLabel: {
    position: { default: null, '@media (max-width: 379.98px)': 'absolute' },
    width: { default: null, '@media (max-width: 379.98px)': 1 },
    height: { default: null, '@media (max-width: 379.98px)': 1 },
    overflow: { default: null, '@media (max-width: 379.98px)': 'hidden' },
    clipPath: { default: null, '@media (max-width: 379.98px)': 'inset(50%)' },
  },
  // the desktop's bar: back on the left of the content, actions on the right
  deskBar: {
    position: 'fixed',
    zIndex: layer.bar,
    top: space.lg,
    left: `calc(${page.sidebar} + ${page.gutter})`,
    right: page.gutter,
    display: { default: 'none', [media.desktop]: 'block' },
    pointerEvents: 'none',
  },
  deskRow: { display: 'flex', alignItems: 'center', gap: space.md },
  deskSide: { display: 'flex', alignItems: 'center', gap: space.md, pointerEvents: 'auto' },
  spacer: { flexGrow: 1 },
  phoneOnly: { display: { default: 'contents', [media.desktop]: 'none' } },
  deskOnly: { display: { default: 'none', [media.desktop]: 'contents' } },
  brand: { fontFamily: font.sans, fontSize: type.headline, fontWeight: 700, color: colors.fg },
  searchRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    width: '100%',
    minHeight: 36,
    marginBlock: space.sm,
    paddingInline: space.md,
    borderWidth: 0,
    borderRadius: 10,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.subhead,
    cursor: 'pointer',
    textAlign: 'start',
  },
  searchKeys: { marginInlineStart: 'auto', fontSize: type.footnote, color: colors.faint },
});

export interface Place {
  value: string;
  label: string;
  icon: string;
  to: string;
  badge?: number;
  /** The perf harness's hook (e2e/phone-perf): 'tab' unless said. */
  perf?: string;
}

/** The page under the bars: marked so WebKit bends it under the glass. */
export function Page({
  children,
  pageRef,
  pinned,
  bare,
  width,
}: {
  children: ReactNode;
  pageRef?: RefObject<HTMLElement | null>;
  pinned?: boolean;
  /** Without bars around it (framed by the T3 desktop). */
  bare?: boolean;
  width?: ScreenWidth;
}) {
  return (
    <main ref={pageRef} {...backdrop} {...stylex.props(styles.main, pinned && styles.pinned, bare && styles.bare)}>
      <div
        {...stylex.props(
          styles.inner,
          width && styles[width],
          bare && (width === 'readable' ? styles.bareReadable : width === 'wide' ? styles.wide : styles.bareInner),
        )}
      >
        {children}
      </div>
    </main>
  );
}

export interface MoreItem {
  label: string;
  icon: string;
  onSelect: () => void;
}

/** The screen's own items, first in More: its other actions and its primary one, reachable however narrow the bar. */
function ScreenItems() {
  const items = useScreenMenu();
  if (!items.length) return null;
  return (
    <>
      <MenuActions actions={items} />
      <MenuSeparator />
    </>
  );
}

/** The bar's one capsule: the screen's actions and More, as one glass surface. */
function Actions({ actions, more }: { actions?: ReactNode; more: MoreItem[] }) {
  return (
    <Toolbar aria-label="Actions">
      <ToolbarGroup>
        {actions}
        <Menu>
          <MenuTrigger variant="circle" bare aria-label="More">
            <Icon name="more" />
          </MenuTrigger>
          <MenuContent align="end">
            <ScreenItems />
            <MenuGroup>
              {more.map((m) => (
                <MenuItem key={m.label} onClick={m.onSelect}>
                  <Icon name={m.icon} />
                  {m.label}
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuContent>
        </Menu>
      </ToolbarGroup>
    </Toolbar>
  );
}

/** A button in the bar's capsule: an icon, named for screen readers. */
export function BarButton({
  icon,
  label,
  onClick,
  perf,
}: {
  icon: string;
  label: string;
  onClick: () => void;
  perf?: string;
}) {
  return (
    <ToolbarButton circle aria-label={label} onClick={onClick} data-perf={perf}>
      <Icon name={icon} />
    </ToolbarButton>
  );
}

/** The bars: on a phone the kit's TopBar over the large title; on a desktop a row over the content. */
export function Bars({
  title,
  back,
  onBack,
  actions,
  more,
  largeTitle,
  width,
}: {
  title: string;
  back?: string;
  onBack: () => void;
  actions?: ReactNode;
  more: MoreItem[];
  largeTitle: RefObject<HTMLElement | null>;
  width?: ScreenWidth;
}) {
  const backButton = back ? <BackButton label={back} aria-label={`Back to ${back}`} onClick={onBack} /> : undefined;
  return (
    <>
      <div {...stylex.props(styles.phoneOnly)}>
        <TopBar
          scroller="window"
          largeTitle={largeTitle}
          title={title}
          leading={back ? <BackButton aria-label={`Back to ${back}`} onClick={onBack} /> : undefined}
          trailing={<Actions actions={actions} more={more} />}
        />
      </div>
      <div {...stylex.props(styles.deskBar)}>
        <div {...stylex.props(styles.inner, width && styles[width], styles.deskRow)}>
          <div {...stylex.props(styles.deskSide)}>{backButton}</div>
          <span {...stylex.props(styles.spacer)} />
          <div {...stylex.props(styles.deskSide)}>
            <Actions actions={actions} more={more} />
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * The row under T3's page header in the T3 desktop's frame: where back goes and the screen's own actions, as T3 sets
 * a page's toolbar. The page's title is T3's header, so it has none; a page with no back and no actions has no row.
 */
export function EmbedBar({
  back,
  onBack,
  actions,
  width,
}: {
  back?: string;
  onBack: () => void;
  actions?: ReactNode;
  width?: ScreenWidth;
}) {
  const items = useScreenMenu();
  const status = useScreenStatus();
  if (!back && !actions && !items.length) return null;
  return (
    <div {...stylex.props(styles.embedBar)}>
      <div
        {...stylex.props(
          styles.inner,
          width === 'readable' ? styles.bareReadable : width === 'wide' ? styles.wide : styles.bareInner,
          styles.embedRow,
        )}
      >
        {back && (
          <Button variant="plain" size="sm" aria-label={`Back to ${back}`} onClick={onBack}>
            <Icon name="back" />
            {back}
          </Button>
        )}
        {status}
        <div {...stylex.props(styles.embedActions)}>
          <Toolbar aria-label="Actions">
            {actions}
            {items.length > 0 && (
              <Menu>
                <MenuTrigger variant="circle" bare aria-label="More">
                  <Icon name="more" />
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuActions actions={items} />
                </MenuContent>
              </Menu>
            )}
          </Toolbar>
        </div>
      </div>
    </div>
  );
}

/** The phone's tab bar: the places, and Search last, which opens the palette. */
export function Tabs({
  places,
  value,
  onChange,
  onSearch,
  away,
}: {
  places: Place[];
  value: string;
  onChange: (value: string) => void;
  onSearch: () => void;
  away: boolean;
}) {
  return (
    <nav aria-label="Places" {...stylex.props(styles.foot, away && styles.footAway)}>
      <TabBar
        aria-label="Places"
        value={value}
        style={{ '--lg-tab-width': `min(76px, calc((100vw - 32px) / ${places.length + 1}))` } as CSSProperties}
        onValueChange={(v) => {
          if (v === 'search') onSearch();
          else if (typeof v === 'string') onChange(v);
        }}
        {...stylex.props(styles.tabs)}
      >
        {places.map((p) => (
          <TabBarItem
            key={p.value}
            value={p.value}
            icon={<Icon name={p.icon} />}
            badge={p.badge || undefined}
            data-perf={p.perf ?? 'tab'}
          >
            <span {...stylex.props(styles.tabLabel)}>{p.label}</span>
          </TabBarItem>
        ))}
        <TabBarItem value="search" icon={<Icon name="search" />}>
          <span {...stylex.props(styles.tabLabel)}>Search</span>
        </TabBarItem>
      </TabBar>
    </nav>
  );
}

/** The desktop's sidebar: search first (⌘K), then the places, then the machine's. */
export function SideNav({
  places,
  machine,
  value,
  onSearch,
  onBrand,
}: {
  places: Place[];
  machine: Place[];
  value: string;
  onSearch: () => void;
  /** A click on the name: the presenting switch's triple click. */
  onBrand?: (e: MouseEvent) => void;
}) {
  const item = (p: Place) => (
    <SidebarItem
      key={p.value}
      current={p.value === value}
      icon={<Icon name={p.icon} />}
      badge={p.badge || undefined}
      render={<Link to={p.to} />}
    >
      {p.label}
    </SidebarItem>
  );
  return (
    <div {...stylex.props(styles.deskOnly)}>
      <Sidebar aria-label="Main">
        <SidebarHeader>
          {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- a triple click is the hidden presenting switch, never a control */}
          <span onClick={onBrand} {...stylex.props(styles.brand)}>
            Agents
          </span>
        </SidebarHeader>
        <button type="button" onClick={onSearch} {...stylex.props(styles.searchRow)}>
          <Icon name="search" />
          Search or run…
          <span {...stylex.props(styles.searchKeys)}>⌘K</span>
        </button>
        <SidebarNav aria-label="Places">{places.map(item)}</SidebarNav>
        <SidebarLabel id="nav-machine">Machine</SidebarLabel>
        <SidebarNav aria-labelledby="nav-machine">{machine.map(item)}</SidebarNav>
      </Sidebar>
    </div>
  );
}

/** The edges where content scrolls under the bars: one masked blur at the top, a wash alone at the foot. */
export function Edges() {
  return (
    <>
      <ScrollEdge side="top" scroller="window" />
      <ScrollEdge side="bottom" scroller="window" blur={false} />
    </>
  );
}

/** Toasts drop in under the bar: solid, so they never add a glass surface. */
export const Toasts = () => <Toaster material="solid" />;

/** The hub hasn't answered for a while: one quiet line at the top until it does. */
export const Reconnecting = () => <output {...stylex.props(styles.lost)}>Reconnecting…</output>;
