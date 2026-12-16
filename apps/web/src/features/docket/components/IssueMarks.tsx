import * as stylex from '@stylexjs/stylex';
import { colors, media, radius, space, text } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { Status as DocketStatus } from '@agentlab/core/docket';
import { statusMark } from '@/features/docket/utils/docket';

const spin = stylex.keyframes({ to: { transform: 'rotate(360deg)' } });

// Linear's issue marks, drawn small and crisp: a priority's bars and a status's circle. Each carries its name for a
// screen reader unless `decorative` (when a word beside it already says it).

const styles = stylex.create({
  svg: { display: 'block', flexShrink: 0, overflow: 'visible' },
  muted: { color: colors.muted },
  urgent: { color: colors.bad },
  tint: (color: string) => ({ color }),
  // a status's own colour can be pale (Linear's light grey for Todo): its edges lean towards the text colour to stay seen
  ink: { stroke: `color-mix(in srgb, currentColor 78%, ${colors.fg})` },
  rim: { stroke: `color-mix(in srgb, currentColor 70%, ${colors.fg})`, strokeWidth: 0.75 },
  fill: { fill: 'currentColor' },
  onFill: { stroke: colors.panel },
  knock: { fill: colors.panel },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    minWidth: 0,
    maxWidth: '100%',
    height: 22,
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    color: colors.muted,
    fontSize: text.caption,
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  pillText: { overflow: 'hidden', textOverflow: 'ellipsis' },
  dot: { width: 8, height: 8, flexShrink: 0, borderRadius: '50%' },
  dotColor: (color: string) => ({ backgroundColor: color }),
  ringOpen: { color: colors.faint },
  ringStarted: { color: colors.muted },
  ringWorking: { color: colors.info },
  ringYou: { color: colors.warn },
  ringStuck: { color: colors.bad },
  ringDone: { color: colors.fg },
  ringCanceled: { color: colors.faint },
  track: { stroke: 'currentColor', opacity: 0.22 },
  // the arc turns about the ring's centre; a person who asks for less motion sees it still
  // the whole mark turns as a box: Safari turns an arc inside it about the wrong point, so it bobs
  spin: {
    transformOrigin: 'center',
    animationName: { default: spin, [media.still]: 'none' },
    animationDuration: '1.1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  onRing: { stroke: colors.panel },
});

const RING_STYLE = {
  open: styles.ringOpen,
  started: styles.ringStarted,
  working: styles.ringWorking,
  you: styles.ringYou,
  stuck: styles.ringStuck,
  done: styles.ringDone,
  canceled: styles.ringCanceled,
} as const;

// the circle's length at radius 9.25, for an arc drawn as a dash
const RING_C = 2 * Math.PI * 9.25;

/** Where a task stands, as a ring at a row's start: open an empty circle, started a still partial ring, working a
 * partial ring that turns (still under reduced motion), you and stuck a whole ring in amber or red with a dot, done a
 * filled check, canceled a filled cross. */
export function TaskRing({
  state,
  label,
  size = 22,
}: {
  state: 'open' | 'started' | 'working' | 'you' | 'stuck' | 'done' | 'canceled';
  label: string;
  size?: number;
}) {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.75 };
  const arc = state === 'working' || state === 'started';
  return (
    <svg
      {...stylex.props(styles.svg, RING_STYLE[state], state === 'working' && styles.spin)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      {...named(label)}
    >
      {(state === 'open' || state === 'you' || state === 'stuck') && <circle cx="12" cy="12" r="9.25" {...stroke} />}
      {arc && (
        <>
          <circle cx="12" cy="12" r="9.25" {...stroke} {...stylex.props(styles.track)} />
          <circle
            cx="12"
            cy="12"
            r="9.25"
            {...stroke}
            strokeLinecap="round"
            strokeDasharray={`${RING_C * (state === 'working' ? 0.3 : 0.5)} ${RING_C}`}
            transform="rotate(-90 12 12)"
          />
        </>
      )}
      {(state === 'working' || state === 'you' || state === 'stuck') && (
        <circle cx="12" cy="12" r="3" fill="currentColor" />
      )}
      {(state === 'done' || state === 'canceled') && (
        <>
          <circle cx="12" cy="12" r="10.5" fill="currentColor" />
          <path
            d={state === 'done' ? 'M7.6 12.3l3 3 5.8-6.4' : 'M8.6 8.6l6.8 6.8M15.4 8.6l-6.8 6.8'}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            {...stylex.props(styles.onRing)}
          />
        </>
      )}
    </svg>
  );
}

/** A label's colour, a small dot (in a picker's row, or several side by side). */
export const LabelDot = ({ color }: { color: string }) => (
  <span {...stylex.props(styles.dot, styles.dotColor(color))} aria-hidden />
);

/** A label as Linear shows one on an issue: its colour's dot and its name in a quiet pill. */
export const LabelPill = ({ name, color }: { name: string; color: string }) => (
  <span {...stylex.props(styles.pill)}>
    <LabelDot color={color} />
    <span {...stylex.props(styles.pillText)}>{name}</span>
  </span>
);

const named = (label: string, decorative?: boolean) =>
  decorative ? { 'aria-hidden': true as const } : { role: 'img' as const, 'aria-label': label };

/** Priority as Linear draws it: none three dim dashes, urgent a filled square with "!", high to low three bars with
 * 3, 2 or 1 filled. */
export function PriorityIcon({
  priority,
  label,
  size = 16,
  decorative,
}: {
  priority: 0 | 1 | 2 | 3 | 4;
  label: string;
  size?: number;
  decorative?: boolean;
}) {
  const a = named(label, decorative);
  if (priority === 1)
    return (
      <svg {...stylex.props(styles.svg, styles.urgent)} width={size} height={size} viewBox="0 0 16 16" {...a}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
        <rect x="7.1" y="4" width="1.8" height="5.6" rx=".9" {...stylex.props(styles.knock)} />
        <circle cx="8" cy="11.6" r="1.05" {...stylex.props(styles.knock)} />
      </svg>
    );
  if (priority === 0)
    return (
      <svg {...stylex.props(styles.svg, styles.muted)} width={size} height={size} viewBox="0 0 16 16" {...a}>
        {[1.5, 6.5, 11.5].map((x) => (
          <rect key={x} x={x} y="7.25" width="3" height="1.5" rx=".75" fill="currentColor" opacity=".55" />
        ))}
      </svg>
    );
  const on = 5 - priority;
  return (
    <svg {...stylex.props(styles.svg, styles.muted)} width={size} height={size} viewBox="0 0 16 16" {...a}>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 5}
          y={14 - (6 + i * 3.5)}
          width="3"
          height={6 + i * 3.5}
          rx="1"
          fill="currentColor"
          opacity={i < on ? 1 : 0.28}
        />
      ))}
    </svg>
  );
}

/** A pie of `fill` (0 to 1) around (7, 7), radius `r`, from twelve o'clock clockwise. */
function pie(fill: number, r: number): string {
  if (fill >= 1) return `M7 ${7 - r}a${r} ${r} 0 1 1 0 ${2 * r}a${r} ${r} 0 1 1 0 ${-2 * r}z`;
  const a = fill * 2 * Math.PI;
  const x = 7 + r * Math.sin(a);
  const y = 7 - r * Math.cos(a);
  return `M7 7V${7 - r}A${r} ${r} 0 ${fill > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)}z`;
}

/** A status as Linear draws it, in its own colour: backlog a dashed circle, unstarted an empty one, started a circle
 * with a pie of `fill`, completed filled with a check, canceled filled with a cross. */
function StatusIcon({
  shape,
  fill = 0,
  color,
  label,
  size = 14,
  decorative,
}: {
  shape: 'dashed' | 'empty' | 'pie' | 'check' | 'cross';
  fill?: number;
  color: string;
  label: string;
  size?: number;
  decorative?: boolean;
}) {
  const ring = { ...stylex.props(styles.ink), fill: 'none', strokeWidth: 1.5 };
  return (
    <svg
      {...stylex.props(styles.svg, styles.tint(color))}
      width={size}
      height={size}
      viewBox="0 0 14 14"
      {...named(label, decorative)}
    >
      {shape === 'dashed' && <circle cx="7" cy="7" r="5.75" {...ring} strokeDasharray="1.4 1.62" />}
      {(shape === 'empty' || shape === 'pie') && <circle cx="7" cy="7" r="5.75" {...ring} />}
      {shape === 'pie' && <path d={pie(fill, 2.9)} {...stylex.props(styles.fill)} />}
      {(shape === 'check' || shape === 'cross') && (
        <>
          <circle cx="7" cy="7" r="6.5" {...stylex.props(styles.fill, styles.rim)} />
          <path
            d={shape === 'check' ? 'M4.3 7.2l1.8 1.8 3.7-3.9' : 'M4.9 4.9l4.2 4.2M9.1 4.9l-4.2 4.2'}
            fill="none"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            {...stylex.props(styles.onFill)}
          />
        </>
      )}
    </svg>
  );
}

/** A board status's circle in its colour and shape. */
export function StatusMark({
  status,
  size,
  decorative,
}: {
  status: DocketStatus | undefined;
  size?: number;
  decorative?: boolean;
}) {
  if (!status) return null;
  const m = statusMark(status);
  return (
    <StatusIcon
      shape={m.shape}
      fill={m.fill}
      color={status.color}
      label={status.name}
      size={size}
      decorative={decorative}
    />
  );
}
