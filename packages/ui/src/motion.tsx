import * as stylex from '@stylexjs/stylex';
import { springEasing, springs } from 'liquid-glass-ui-sdk';
import { colors, media, space } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useLayoutEffect, type RefObject } from 'react';

// moved, not repainted: a transform runs on the compositor, a background position repaints every frame
const run = stylex.keyframes({ to: { transform: 'translateX(20px)' } });

const styles = stylex.create({
  // work in progress: a dashed line running along the foot of its (relatively positioned) parent
  liveLine: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    height: 1,
    pointerEvents: 'none',
    overflow: 'hidden',
    '::before': {
      content: '""',
      position: 'absolute',
      insetBlock: 0,
      left: -20,
      right: 0,
      backgroundImage: `repeating-linear-gradient(90deg, ${colors.info} 0 6px, transparent 6px 10px)`,
      backgroundSize: '20px 1px',
      animationName: { default: run, [media.still]: 'none' },
      animationDuration: '1s',
      animationTimingFunction: 'linear',
      animationIterationCount: 'infinite',
    },
  },
  liveTop: { top: 0, bottom: 'auto' },
  liveInline: { position: 'relative', display: 'block', marginBlockStart: space.xs },
});

/** The running line: along its parent's foot (or `top`), or a line of its own (`inline`). */
export const LiveLine = ({ top, inline }: { top?: boolean; inline?: boolean }) => (
  <span {...stylex.props(styles.liveLine, top && styles.liveTop, inline && styles.liveInline)} aria-hidden="true" />
);

const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// the kit's springs as easings: a moved item glides, a new one pops in as a popup does
let eased: { glide: { easing: string; duration: number }; enter: { easing: string; duration: number } } | null = null;
const easings = () => (eased ??= { glide: springEasing(springs.pop), enter: springEasing(springs.popup) });

// where each item stood before a change, per root, until the change renders
const before = new WeakMap<Element, { at: number; rects: Map<string, DOMRect> }>();
// only what is in sight moves, and never more than this many
const FLIP_MAX = 80;

const inSight = (r: DOMRect) => r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;

/** Notes where each `data-flip` item of every `data-flip-root` stands, so the next change useFlip sees slides the moved
 * ones from there and pops the new ones in. Call it just before a change that moves things (a status, a column shown). */
export function captureFlip() {
  if (still()) return;
  for (const root of document.querySelectorAll('[data-flip-root]')) {
    const rects = new Map<string, DOMRect>();
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      if (rects.size >= FLIP_MAX) break;
      const r = el.getBoundingClientRect();
      if (inSight(r)) rects.set(el.dataset.flip ?? '', r);
    }
    before.set(root, { at: performance.now(), rects });
  }
}

/** FLIP for the `data-flip` items under `ref` (marked `data-flip-root`): once `a` or `b` changes after a captureFlip,
 * each moved item slides from where it was and each new one pops in. Transform and opacity only, on the compositor. */
export function useFlip(ref: RefObject<HTMLElement | null>, a: unknown, b?: unknown) {
  useLayoutEffect(() => {
    const root = ref.current;
    const was = root && before.get(root);
    if (!root || !was) return;
    before.delete(root);
    // a capture whose change never came is stale
    if (performance.now() - was.at > 1500 || still()) return;
    const { glide, enter } = easings();
    // an item inside a moved one (a card in a column) only moves by its own part; inside a new one it comes with it
    const moved = new Map<Element, { dx: number; dy: number } | 'new'>();
    let n = 0;
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      if (n >= FLIP_MAX) break;
      const now = el.getBoundingClientRect();
      if (!inSight(now)) continue;
      const outer = el.parentElement?.closest('[data-flip]');
      const carried = outer ? moved.get(outer) : undefined;
      if (carried === 'new') continue;
      const old = was.rects.get(el.dataset.flip ?? '');
      if (!old) {
        n++;
        moved.set(el, 'new');
        el.animate(
          [
            { opacity: 0, transform: 'scale(0.96)' },
            { opacity: 1, transform: 'none' },
          ],
          enter,
        );
        continue;
      }
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      moved.set(el, { dx, dy });
      const ownX = dx - (carried?.dx ?? 0);
      const ownY = dy - (carried?.dy ?? 0);
      if (Math.abs(ownX) < 1 && Math.abs(ownY) < 1) continue;
      n++;
      el.animate([{ transform: `translate(${ownX}px, ${ownY}px)` }, { transform: 'none' }], glide);
    }
  }, [ref, a, b]);
}
