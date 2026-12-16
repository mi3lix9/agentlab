import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// Colours a person picks for a status, a label or a companion: Linear's swatches in a row, and a companion's face as
// its initial in a ring of its colour.

const styles = stylex.create({
  row: { display: 'flex', flexWrap: 'wrap', gap: space.xs, margin: 0, padding: 0, borderWidth: 0, minWidth: 0 },
  swatch: {
    appearance: 'none',
    display: 'grid',
    placeItems: 'center',
    width: { default: 32, [media.coarse]: 44 },
    height: { default: 32, [media.coarse]: 44 },
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  dot: { display: 'grid', placeItems: 'center', width: 20, height: 20, borderRadius: radius.pill, color: colors.bg },
  fill: (color: string) => ({ backgroundColor: color }),
  ring: (color: string) => ({ borderColor: color, color }),
  initial: {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 30,
    height: 30,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderStyle: 'solid',
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 700,
  },
});

/** `options`' colours as swatches; the chosen one wears a check (a colour from elsewhere is kept until another is
 * picked). */
export function ColorPicker({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { name: string; color: string }[];
  onChange: (color: string) => void;
}) {
  return (
    <fieldset aria-label={label} {...stylex.props(styles.row)}>
      {options.map((p) => {
        const on = p.color === value.toLowerCase();
        return (
          <button
            key={p.color}
            type="button"
            aria-label={on ? `${p.name}, chosen` : p.name}
            aria-pressed={on}
            title={p.name}
            {...stylex.props(styles.swatch)}
            onClick={() => {
              onChange(p.color);
            }}
          >
            <span aria-hidden {...stylex.props(styles.dot, styles.fill(p.color))}>
              {on && <Icon name="check" size={12} />}
            </span>
          </button>
        );
      })}
    </fieldset>
  );
}

/** A companion's face: its initial in a ring of its colour. */
export const RingMark = ({ name, color }: { name: string; color: string }) => (
  <span aria-hidden {...stylex.props(styles.initial, styles.ring(color))}>
    {(name.trim()[0] ?? '?').toUpperCase()}
  </span>
);
