import * as stylex from '@stylexjs/stylex';
import { Button, Group, Icon, Row, SearchField, Sheet, SheetContent, SheetTitle } from 'liquid-glass-ui-sdk';
import { colors, font, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useDeferredValue, useEffect, useState, type ReactNode } from 'react';
import { useWide } from './hooks/useMedia';
import { DeskDialog } from './DeskDialog';
import { PersonMark } from './marks';
import { check, press } from './targets';

// Picking from a long list: a channel, a person, a status, labels. A search over the list, the current picks ticked;
// a tap picks and closes (several at once stay open until Done). Solid, like every sheet.

const styles = stylex.create({
  sheet: { display: 'grid', gap: space.lg, alignContent: 'start', minWidth: 0 },
  head: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', gap: space.md },
  title: {
    fontFamily: font.sans,
    fontSize: type.headline,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  tick: { color: colors.accent },
  hint: { color: colors.muted, fontSize: type.footnote, fontVariantNumeric: 'tabular-nums' },
  end: { display: 'inline-flex', alignItems: 'center', gap: space.sm },
});

export interface PickItem {
  value: string;
  label: string;
  /** A person's picture: the item shows as a person. */
  avatar?: string;
  person?: boolean;
  /** Its mark: a status's circle, a label's dot. */
  icon?: ReactNode;
  /** A quiet word at the end: a handle, an identifier, a key. */
  hint?: string;
  /** More words it is found by. */
  keywords?: string[];
  /** The header of the group it is listed under. */
  group?: string;
}

const SHOWN = 60;

export function PickerSheet({
  open,
  onOpenChange,
  title,
  items,
  value,
  values,
  onPick,
  placeholder = 'Search',
  empty = 'Nothing matches',
  free,
  none,
  onMiss,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  items: PickItem[];
  value?: string;
  /** Several can be picked: a tap ticks or unticks one and the sheet stays until Done. */
  values?: string[];
  onPick: (value: string) => void;
  placeholder?: string;
  empty?: string;
  /** What was typed can be picked too, when nothing matches it exactly: a GitHub login nobody listed. */
  free?: string;
  /** A first row that picks nothing: "Not linked". */
  none?: string;
  /** Asked once the search finds nothing: the list may be stale (a channel made a moment ago). */
  onMiss?: () => void;
  /** What was typed can be made: a new label. */
  onCreate?: (name: string) => void;
}) {
  const wide = useWide();
  const [query, setQuery] = useState('');
  const words = useDeferredValue(query.trim().toLowerCase());
  const multi = values !== undefined;
  const found = words
    ? items.filter(
        (i) =>
          i.label.toLowerCase().includes(words) ||
          i.value.toLowerCase() === words ||
          (i.hint?.toLowerCase().includes(words) ?? false) ||
          i.keywords?.some((k) => k.toLowerCase().includes(words)),
      )
    : items;
  const exact = items.some((i) => i.value.toLowerCase() === words || i.label.toLowerCase() === words);
  useEffect(() => {
    if (open && words && !found.length) onMiss?.();
  }, [open, words, found.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => {
    onOpenChange(false);
    setQuery('');
  };
  const pick = (v: string) => {
    onPick(v);
    if (!multi) close();
  };
  const create = () => {
    onCreate?.(query.trim());
    setQuery('');
  };
  const ticked = (v: string) => (multi ? values.includes(v) : v === value);
  const row = (i: PickItem) => (
    <Row
      key={i.value}
      icon={
        i.icon ??
        (i.person || i.avatar !== undefined ? <PersonMark name={i.label} src={i.avatar || undefined} /> : undefined)
      }
      title={i.label}
      trailing={
        i.hint || ticked(i.value) ? (
          <span {...stylex.props(styles.end)}>
            {i.hint && <span {...stylex.props(styles.hint)}>{i.hint}</span>}
            {ticked(i.value) && <Icon name="check" {...stylex.props(styles.tick)} />}
          </span>
        ) : undefined
      }
      render={
        multi
          ? check(ticked(i.value), () => {
              pick(i.value);
            })
          : press(() => {
              pick(i.value);
            })
      }
    />
  );
  const shown = found.slice(0, SHOWN);
  const groups = [...new Set(shown.map((i) => i.group ?? ''))];
  const making = !!onCreate && !!words && !exact;
  const list = (
    <>
      <SearchField
        aria-label={placeholder}
        placeholder={placeholder}
        value={query}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => {
          setQuery(e.target.value);
        }}
        onKeyDown={(e) => {
          // Enter picks the first match, or makes what was typed
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const first = found[0];
          if (first) pick(first.value);
          else if (making) create();
        }}
      />
      {(none && !words) || shown.length
        ? (groups.length ? groups : ['']).map((g, n) => (
            <Group key={g || 'all'} header={g || undefined}>
              {n === 0 && none && !words && (
                <Row
                  title={none}
                  trailing={!value ? <Icon name="check" {...stylex.props(styles.tick)} /> : undefined}
                  render={press(() => {
                    pick('');
                  })}
                />
              )}
              {shown.filter((i) => (i.group ?? '') === g).map(row)}
            </Group>
          ))
        : null}
      {((free && words && !exact) || making || !found.length || found.length > SHOWN) && (
        <Group>
          {free && words && !exact && (
            <Row
              icon={<Icon name="plus" />}
              title={`${free} “${query.trim()}”`}
              variant="action"
              render={press(() => {
                pick(query.trim().replace(/^@/, ''));
              })}
            />
          )}
          {making && (
            <Row
              icon={<Icon name="plus" />}
              title={`Create “${query.trim()}”`}
              variant="action"
              render={press(create)}
            />
          )}
          {!found.length && !(free && words) && !making && <Row title={empty} disabled />}
          {found.length > SHOWN && <Row title={`${found.length - SHOWN} more: type to narrow`} disabled />}
        </Group>
      )}
    </>
  );
  if (wide)
    return (
      <DeskDialog
        open={open}
        onOpenChange={(o) => {
          if (o) onOpenChange(true);
          else close();
        }}
        title={title}
        width="sm"
        initialFocus="input"
        foot={
          multi && (
            <Button variant="filled" onClick={close}>
              Done
            </Button>
          )
        }
      >
        {list}
      </DeskDialog>
    );
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (o) onOpenChange(true);
        else close();
      }}
      snapPoints={[1]}
    >
      <SheetContent material="solid" data-perf="sheet">
        <div {...stylex.props(styles.sheet)}>
          <div {...stylex.props(styles.head)}>
            <SheetTitle {...stylex.props(styles.title)}>{title}</SheetTitle>
            <Button variant="plain" onClick={close}>
              {multi ? 'Done' : 'Cancel'}
            </Button>
          </div>
          {list}
        </div>
      </SheetContent>
    </Sheet>
  );
}
