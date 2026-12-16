import { GlyphTile, Group, page, Row } from '@agentlab/ui';
import { useT3Desktop } from '@/shared/api/queries';
import { embedded } from '@/shared/api/embed';

/** A row on Needs you that opens System's "Use in T3 desktop" card. Nothing where this hub does not serve it, nor inside
 * the desktop's own frame (it is already there). */
export function T3DesktopLink() {
  const d = useT3Desktop().data;
  if (!d || d.state === 'off' || embedded()) return null;
  return (
    <Group>
      <Row
        icon={<GlyphTile icon="link" />}
        title="Use in T3 desktop"
        detail="Address and steps"
        chevron
        render={page('/system#t3-desktop')}
      />
    </Group>
  );
}
