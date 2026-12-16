import * as stylex from '@stylexjs/stylex';

/** A desktop page's frame: where the floating sidebar ends (8 + 248), and the gutter beside the content, which grows
 * with the window. */
export const page = stylex.defineConsts({
  sidebar: '256px',
  gutter: 'clamp(32px, 2.6vw, 56px)',
});

/** T3's own step between a phone and a desktop (Tailwind's `sm`), which the embedded hub follows. */
export const t3 = stylex.defineConsts({ sm: '@media (min-width: 640px)' });
