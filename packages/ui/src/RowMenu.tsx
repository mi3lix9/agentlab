import * as stylex from '@stylexjs/stylex';
import {
  Icon,
  Menu,
  MenuContent,
  MenuContextTrigger,
  MenuGroup,
  MenuCheckboxItem,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from 'liquid-glass-ui-sdk';
import { colors } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { glyph } from './marks';

// A row's own actions behind one ••• at its end: Logs, Restart…, Remove…. The row keeps one tap target; what it does
// besides opening sits here, the same for a finger, a mouse, a key and a screen reader.

const styles = stylex.create({
  danger: { color: colors.bad },
  area: { display: 'block', minWidth: 0 },
});

export interface RowAction {
  label: string;
  /** Its glyph; none for an emoji, which is its own mark. */
  icon?: string;
  onSelect: () => void;
  /** Removes or ends something: red, after a line, last. */
  danger?: boolean;
  disabled?: boolean;
  /** A toggle: it shows whether it is on, and no other action shows a check. */
  checked?: boolean;
}

/** A menu's actions: the safe ones, then the ones that remove or end something, after a line. */
export function MenuActions({ actions }: { actions: readonly RowAction[] }) {
  const safe = actions.filter((a) => !a.danger);
  const danger = actions.filter((a) => a.danger);
  const item = (a: RowAction) =>
    a.checked === undefined ? (
      <MenuItem key={a.label} disabled={a.disabled} onClick={a.onSelect} {...stylex.props(a.danger && styles.danger)}>
        {a.icon && <Icon name={glyph(a.icon)} />}
        {a.label}
      </MenuItem>
    ) : (
      <MenuCheckboxItem
        key={a.label}
        value={a.label}
        closeOnSelect
        checked={a.checked}
        disabled={a.disabled}
        onCheckedChange={a.onSelect}
      >
        {a.label}
      </MenuCheckboxItem>
    );
  return (
    <>
      {safe.length > 0 && <MenuGroup>{safe.map(item)}</MenuGroup>}
      {safe.length > 0 && danger.length > 0 && <MenuSeparator />}
      {danger.length > 0 && <MenuGroup>{danger.map(item)}</MenuGroup>}
    </>
  );
}

/** `icon`: the trigger's glyph when it is not the row's other actions (a reaction's smile). */
export function RowMenu({
  label,
  actions,
  icon = 'more',
  text,
}: {
  label: string;
  actions: RowAction[];
  icon?: string;
  /** Its label shown beside the icon, on a tinted pill ("Add relation"). */
  text?: boolean;
}) {
  return (
    <Menu>
      {text ? (
        <MenuTrigger variant="tinted" size="sm">
          <Icon name={glyph(icon)} />
          {label}
        </MenuTrigger>
      ) : (
        <MenuTrigger variant="circle" size="sm" bare aria-label={label}>
          <Icon name={glyph(icon)} />
        </MenuTrigger>
      )}
      <MenuContent align="end">
        <MenuActions actions={actions} />
      </MenuContent>
    </Menu>
  );
}

/** The same actions on a long press or a right-click over `children` (a card); keys reach them through its own menu. */
export function ContextActions({ actions, children }: { actions: RowAction[]; children: ReactNode }) {
  return (
    <Menu>
      <MenuContextTrigger {...stylex.props(styles.area)}>{children}</MenuContextTrigger>
      <MenuContent>
        <MenuActions actions={actions} />
      </MenuContent>
    </Menu>
  );
}
