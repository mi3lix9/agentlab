import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, font, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useState } from 'react';
import { PersonMark } from './marks';
import { PickerSheet, type PickItem } from './PickerSheet';

// People picked from a list, each a chip with its picture and a remove button, and Add people to pick more: who may
// give a companion work on a channel. The list is the app's directory; ids nobody listed still show, by id.

const styles = stylex.create({
  field: { display: 'grid', gap: space.sm, minWidth: 0, margin: 0, padding: 0, borderWidth: 0 },
  label: {
    padding: 0,
    marginBottom: space.sm,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    color: colors.fg,
  },
  chips: { display: 'flex', flexWrap: 'wrap', gap: space.sm, margin: 0, padding: 0, listStyle: 'none' },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 34,
    maxWidth: '100%',
    paddingInlineStart: space.xs,
    borderRadius: radius.pill,
    backgroundColor: colors.idleSoft,
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: type.subhead,
    boxSizing: 'border-box',
  },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  remove: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    width: size.touch,
    height: 34,
    marginInlineStart: `calc(-1 * ${space.sm})`,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: 'transparent',
    color: colors.muted,
    cursor: 'pointer',
    outline: 'none',
    WebkitTapHighlightColor: 'transparent',
    boxShadow: { default: 'none', ':focus-visible': `inset 0 0 0 2px ${colors.focus}` },
  },
  add: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    minHeight: 34,
    paddingInline: space.md,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: colors.accentSoft,
    color: colors.accent,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    cursor: 'pointer',
    outline: 'none',
    WebkitTapHighlightColor: 'transparent',
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.focus}` },
  },
  note: { margin: 0, fontFamily: font.sans, fontSize: type.footnote, lineHeight: 1.38, color: colors.muted },
});

export function PeopleField({
  label,
  people,
  picked,
  onChange,
  note,
  placeholder = 'Search people',
}: {
  label: string;
  /** Who can be picked: the app's directory, each with a picture when it has one. */
  people: PickItem[];
  picked: string[];
  onChange: (ids: string[]) => void;
  note?: string;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const byId = new Map(people.map((p) => [p.value, p]));
  return (
    <fieldset {...stylex.props(styles.field)}>
      <legend {...stylex.props(styles.label)}>{label}</legend>
      <ul {...stylex.props(styles.chips)}>
        {picked.map((id) => {
          const p = byId.get(id);
          const name = p?.label ?? id;
          return (
            <li key={id} {...stylex.props(styles.chip)}>
              <PersonMark name={name} src={p?.avatar || undefined} size="tiny" />
              <span {...stylex.props(styles.name)}>{name}</span>
              <button
                type="button"
                aria-label={`Remove ${name}`}
                onClick={() => {
                  onChange(picked.filter((x) => x !== id));
                }}
                {...stylex.props(styles.remove)}
              >
                <Icon name="close" size={14} aria-hidden />
              </button>
            </li>
          );
        })}
        <li>
          <button
            type="button"
            onClick={() => {
              setOpen(true);
            }}
            {...stylex.props(styles.add)}
          >
            <Icon name="plus" size={14} aria-hidden />
            {picked.length ? 'Add' : 'Add people'}
          </button>
        </li>
      </ul>
      {note && <p {...stylex.props(styles.note)}>{note}</p>}
      <PickerSheet
        open={open}
        onOpenChange={setOpen}
        title="Add people"
        items={people.map((p) => ({ ...p, person: true }))}
        values={picked}
        onPick={(id) => {
          onChange(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
        }}
        placeholder={placeholder}
        empty="Nobody matches"
      />
    </fieldset>
  );
}
