import * as stylex from '@stylexjs/stylex';
import { Icon, isIconName, Tile, type IconName } from 'liquid-glass-ui-sdk';
import { colors, font, radius, size, text } from 'liquid-glass-ui-sdk/tokens.stylex';
import { createContext, useContext } from 'react';
import { AGENT_HUES, APP_COLORS, BRAND_COLORS } from './theme';

// Who and where, drawn small: an agent's rounded square in its hue, a person's circle, a chat app's own tile.

const styles = stylex.create({
  mark: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    color: colors.onAccent,
    fontFamily: font.sans,
    fontWeight: 600,
    userSelect: 'none',
  },
  agent: { width: size.avatar, height: size.avatar, borderRadius: radius.sm, fontSize: text.subhead },
  small: { width: size.tile, height: size.tile, borderRadius: radius.tile, fontSize: text.footnote },
  large: { width: 64, height: 64, borderRadius: 16, fontSize: 26 },
  person: {
    width: size.avatar,
    height: size.avatar,
    borderRadius: 999,
    fontSize: text.subhead,
    backgroundColor: colors.tileFill,
  },
  // a face on a card or a list row
  tiny: { width: 20, height: 20, borderRadius: radius.xs, fontSize: text.caption },
  round: { borderRadius: 999 },
  photo: { objectFit: 'cover' },
  hue: (color: string) => ({ backgroundColor: color }),
  // the host agent: the page's own colours swapped, so it never reads as one of the people's hues
  host: { backgroundColor: colors.fg, color: colors.bg },
  appGlyph: { width: '1.15em', height: '1.15em' },
});

const HUES = Object.values(AGENT_HUES);

/** An agent's hue: the one its owner chose, else one picked from its name (stable across reloads and devices). */
function agentHue(name: string, chosen?: Record<string, string>): string {
  const named = chosen?.[name];
  if (named && AGENT_HUES[named]) return AGENT_HUES[named];
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return HUES[h % HUES.length] ?? colors.tileFill;
}

const initial = (name: string) => (name.trim()[0] ?? '?').toUpperCase();

/** The hues owners chose for their agents (the hub's nav), for every AgentMark under it. */
export const AgentHues = createContext<Record<string, string> | undefined>(undefined);

/** An agent: a rounded square in its hue with its initial; the host agent a shield on the inverted page colours. */
export function AgentMark({
  name,
  host,
  hues,
  size: shape = 'regular',
}: {
  name: string;
  host?: boolean;
  hues?: Record<string, string>;
  size?: 'tiny' | 'small' | 'regular' | 'large';
}) {
  const chosen = useContext(AgentHues);
  const box =
    shape === 'tiny' ? styles.tiny : shape === 'small' ? styles.small : shape === 'large' ? styles.large : styles.agent;
  if (host)
    return (
      <span aria-hidden data-mark="host" {...stylex.props(styles.mark, box, styles.host)}>
        <Icon name="shield" />
      </span>
    );
  return (
    <span aria-hidden {...stylex.props(styles.mark, box, styles.hue(agentHue(name, hues ?? chosen)))}>
      {initial(name)}
    </span>
  );
}

/** A person: their picture in the chat app when there is one, else a grey circle with their initial. */
export function PersonMark({ name, src, size: shape }: { name: string; src?: string; size?: 'tiny' }) {
  const tiny = shape === 'tiny' && [styles.tiny, styles.round];
  if (src) return <img alt="" src={src} {...stylex.props(styles.mark, styles.person, tiny, styles.photo)} />;
  return (
    <span aria-hidden {...stylex.props(styles.mark, styles.person, tiny)}>
      {initial(name)}
    </span>
  );
}

/** A chat app's tile, in the app's own colour: the one tile that keeps an identity colour. `path` is its glyph. */
export function ChatAppTile({ id, path }: { id: string; path: string }) {
  return (
    <Tile color={APP_COLORS[id] ?? undefined}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...stylex.props(styles.appGlyph)}
      >
        <path d={path} />
      </svg>
    </Tile>
  );
}

// icon names the hub's data still sends, as the kit's glyphs
const HUB_ICONS: Readonly<Record<string, IconName>> = {
  github: 'branch',
  broom: 'archive',
  arrow: 'forward',
  slack: 'chat',
  history: 'clock',
  layers: 'library',
  user: 'person',
  sort: 'filter',
  refresh: 'restart',
  next: 'forward',
};

/** A kit glyph for a name from the hub's data; an unknown name shows the info glyph, never an empty tile. */
export function glyph(name: string): IconName {
  return isIconName(name) ? name : (HUB_ICONS[name] ?? 'info');
}

/** A neutral tile with one of the kit's glyphs: what most rows lead with. */
export const GlyphTile = ({ icon, tone }: { icon: string; tone?: 'accent' | 'ok' | 'warn' | 'bad' | 'info' }) => (
  <Tile tone={tone}>
    <Icon name={glyph(icon)} />
  </Tile>
);

// the providers' and connectors' marks: filled shapes, or strokes where `stroke` says so
const BRANDS: Readonly<Record<string, { d: string; stroke?: boolean }>> = {
  claude: {
    d: 'M12 2.5l1.6 6.2 5.5-3.3-3.3 5.5 6.2 1.6-6.2 1.6 3.3 5.5-5.5-3.3L12 21.5l-1.6-6.2-5.5 3.3 3.3-5.5-6.2-1.6 6.2-1.6-3.3-5.5 5.5 3.3z',
  },
  codex: { d: 'M21.5 12a9.5 9.5 0 1 1-19 0a9.5 9.5 0 1 1 19 0zM8.5 9.5l3 2.5-3 2.5M13 15h3', stroke: true },
  github: {
    d: 'M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.4 1.1 2.9.8.1-.6.4-1.1.6-1.3-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.6 9.6 0 0 1 5 0c1.9-1.3 2.8-1 2.8-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.7-4.6 5 .4.3.7.9.7 1.9v2.8c0 .3.2.6.7.5A10 10 0 0 0 12 2z',
  },
  expo: {
    d: 'M11.2 5.6c.4-.6 1.2-.6 1.6 0l8 12.4c.4.6 0 1.4-.8 1.4-.3 0-.6-.2-.8-.4L12 8.6l-7.2 10.4c-.2.3-.5.4-.8.4-.8 0-1.2-.8-.8-1.4z',
  },
  sentry: {
    d: 'M12 3.5L3 19h4.2a6.5 6.5 0 0 0-3.4-5.4M12 3.5l3.4 5.9a11 11 0 0 1 5.6 9.6h-4.3a6.7 6.7 0 0 0-3.4-5.8l-1.9 3.2a3 3 0 0 1 1.6 2.6',
    stroke: true,
  },
  axiom: { d: 'M12 3.5 2.8 20h4.4L12 11.4 16.8 20h4.4zM9.4 16.2h5.2', stroke: true },
  posthog: {
    d: 'M2 17.5 7.5 23H2zM2 11l12 12H8.5L2 16.5zM2 4.5 18.5 21l-2 2h-2L2 10.5zM8.5 11l6.5 6.5-2 2-6.5-6.5zM8.5 4.5 15 11l-2 2-6.5-6.5z',
  },
  linear: {
    d: 'M3.2 13.6l7.2 7.2A9 9 0 0 1 3.2 13.6zM3 11l10 10a9 9 0 0 0 2.2-.4L3.4 8.8A9 9 0 0 0 3 11zm1.4-4.1l12.7 12.7a9 9 0 0 0 1.6-1.2L5.6 5.3c-.5.5-.9 1-1.2 1.6zM7.3 4A9 9 0 0 1 20 16.7z',
  },
};

const brand = stylex.create({
  tile: {
    width: size.tile,
    height: size.tile,
    borderRadius: radius.tile,
    backgroundColor: colors.idleSoft,
    color: colors.fg,
    fontSize: text.footnote,
  },
  glyph: { width: '1.25em', height: '1.25em', fontSize: text.subhead },
  ink: (color: string) => ({ color }),
});

/** A sign-in provider or connector: its mark on a neutral tile, in its brand colour; one without a mark shows its
 * initial. */
export function BrandTile({ name, label }: { name: string; label?: string }) {
  const mark = BRANDS[name];
  const ink = BRAND_COLORS[name];
  return (
    <span aria-hidden {...stylex.props(styles.mark, brand.tile, ink ? brand.ink(ink) : null)}>
      {mark ? (
        <svg
          viewBox="0 0 24 24"
          fill={mark.stroke ? 'none' : 'currentColor'}
          stroke={mark.stroke ? 'currentColor' : 'none'}
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          {...stylex.props(brand.glyph)}
        >
          <path d={mark.d} />
        </svg>
      ) : (
        initial(label || name)
      )}
    </span>
  );
}
