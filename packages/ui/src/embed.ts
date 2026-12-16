import { setSolid } from 'liquid-glass-ui-sdk';
import { T3_TOKENS, type T3Tokens } from '@agentlab/core/embed-rules';
import { applyEmbedTheme } from './theme';

// Embed mode: the hub framed by the T3 desktop, in T3's look (theme.ts) with T3's own tokens.

let on = false;

/** Whether the hub is drawn for the T3 desktop's frame (set once by boot, before the first render). */
export const embedOn = (): boolean => on;

/** Draws the hub in T3's look from here on: the kit's glass solid, T3's tokens as the page's variables. */
export function startEmbed() {
  on = true;
  applyEmbedTheme();
  setSolid(true);
  document.documentElement.dataset.embed = 't3';
  // T3 sets its text in Inter (bundled in its app, where the frame can't reach it): the same face, loaded only here
  void import('@fontsource-variable/inter/wght.css');
}

/** T3's tokens as the page's variables, `--t3-<name>`; a token T3 stops sending goes back to its default. */
export function setEmbedTokens(tokens: T3Tokens) {
  const root = document.documentElement.style;
  for (const name of T3_TOKENS) {
    const value = tokens[name];
    if (value === undefined) root.removeProperty(`--t3-${name}`);
    else root.setProperty(`--t3-${name}`, value);
  }
}
