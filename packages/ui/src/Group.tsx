import * as stylex from '@stylexjs/stylex';
import { Group as KitGroup } from 'liquid-glass-ui-sdk';
import { colors, font, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useId, type ReactNode } from 'react';
import { embedOn } from './embed';

const styles = stylex.create({
  // in T3's frame a group's caption is a section title, as T3's settings set them: plain, 16px, semibold, over the group
  section: { display: 'grid', gap: space.lg, minWidth: 0 },
  title: {
    margin: 0,
    paddingInline: space.xl,
    fontFamily: font.sans,
    fontSize: type.section,
    fontWeight: 600,
    lineHeight: 1.5,
    color: colors.fg,
  },
});

/** Rows on one panel, with an optional caption above and a footnote below (the kit's Group; in T3's frame the caption
 * is a section title). */
export function Group({ header, footer, children }: { header?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  const id = useId();
  if (!embedOn() || !header)
    return (
      <KitGroup header={header} footer={footer}>
        {children}
      </KitGroup>
    );
  return (
    <section aria-labelledby={id} {...stylex.props(styles.section)}>
      <h3 id={id} {...stylex.props(styles.title)}>
        {header}
      </h3>
      <KitGroup footer={footer}>{children}</KitGroup>
    </section>
  );
}
