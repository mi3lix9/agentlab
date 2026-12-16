import { Button, Group, Row } from 'liquid-glass-ui-sdk';
import { Inline } from './layout';
import { GlyphTile } from './marks';

/** Unsaved changes of an editor: what is wrong with them, Discard and Save. */
export function SaveBar({
  what,
  problem = '',
  disabled = false,
  onDiscard,
  onSave,
}: {
  what: string;
  problem?: string;
  disabled?: boolean;
  onDiscard: () => void;
  onSave: () => unknown;
}) {
  return (
    <Group footer={problem ? undefined : 'Unsaved changes.'}>
      {problem && <Row icon={<GlyphTile icon="alert" tone="bad" />} title={<span role="alert">{problem}</span>} wrap />}
      <Row
        title={`Unsaved ${what}`}
        trailing={
          <Inline gap="sm">
            <Button variant="plain" size="sm" onClick={onDiscard}>
              Discard
            </Button>
            <Button variant="filled" size="sm" disabled={disabled} onClick={() => void onSave()}>
              {`Save ${what}`}
            </Button>
          </Inline>
        }
      />
    </Group>
  );
}
