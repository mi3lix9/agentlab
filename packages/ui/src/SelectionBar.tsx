import * as stylex from '@stylexjs/stylex';
import { Glass, Icon, Toolbar, ToolbarButton, ToolbarSeparator } from 'liquid-glass-ui-sdk';
import { colors, font, layer, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// What is picked, floating over the page's foot (above a phone's tab bar): how many, then the changes for them all.
// One tab stop, arrow keys between its buttons; each button's name is what a screen reader says.

const styles = stylex.create({
  dock: {
    position: 'fixed',
    zIndex: layer.bar,
    insetInline: 0,
    bottom: { default: 'calc(env(safe-area-inset-bottom) + 84px)', [media.desktop]: space.xxl },
    paddingInlineStart: { default: space.md, [media.desktop]: 280 },
    paddingInlineEnd: space.md,
    display: 'flex',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
  bar: { pointerEvents: 'auto', maxWidth: '100%' },
  group: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    maxWidth: '100%',
    minWidth: 0,
    padding: 3,
    borderRadius: radius.pill,
    overflowX: 'auto',
  },
  count: {
    paddingInline: space.md,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    color: colors.fg,
  },
});

interface SelectionAction {
  label: string;
  icon: string;
  /** Shown beside its icon, for the change the bar is mostly for: "Watch 3". */
  text?: string;
  /** Its key on a desktop: "S". */
  keys?: string;
  onPress: () => unknown;
}

export function SelectionBar({
  count,
  label,
  actions,
  onClear,
}: {
  count: number;
  label: string;
  actions: SelectionAction[];
  onClear: () => void;
}) {
  if (!count) return null;
  return (
    <div {...stylex.props(styles.dock)}>
      <Toolbar aria-label={label} {...stylex.props(styles.bar)}>
        <Glass weight="thick" {...stylex.props(styles.group)}>
          <span {...stylex.props(styles.count)}>{count} selected</span>
          <ToolbarSeparator />
          {actions.map((a) => (
            <ToolbarButton
              key={a.label}
              circle={!a.text}
              size="sm"
              aria-label={a.label}
              title={a.keys ? `${a.label} (${a.keys})` : a.label}
              aria-keyshortcuts={a.keys}
              onClick={() => {
                void a.onPress();
              }}
            >
              <Icon name={a.icon} />
              {a.text}
            </ToolbarButton>
          ))}
          <ToolbarButton
            circle
            size="sm"
            aria-label="Clear the selection"
            title="Clear the selection (Escape)"
            onClick={onClear}
          >
            <Icon name="close" />
          </ToolbarButton>
        </Glass>
      </Toolbar>
    </div>
  );
}
