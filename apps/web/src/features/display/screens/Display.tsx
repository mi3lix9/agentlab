import { useDisplay } from '@/shared/api/queries';
import type { DisplayMode } from '@agentlab/core/hub-system';
import { EmptyState, Group, Icon, Row, SkeletonRows, Status, SwitchRow, ChipMenu, Screen } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

const back = { label: 'System', to: '/system' };

const MODES: { value: DisplayMode; label: string }[] = [
  { value: 'show', label: 'Show' },
  { value: 'present', label: 'Hide while presenting' },
  { value: 'hide', label: 'Always hide' },
];

/** What the hub shows, and Presenting: one switch that hides everything marked so, with nothing on screen saying so. */
export default function Display() {
  const read = useDisplay();
  const act = useAct();
  const d = read.data;
  if (!d)
    return (
      <Screen title="Presenting" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read display settings">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const items = d.groups.flatMap((g) => g.items);
  const hidden = items.filter((i) => i.mode === 'hide' || (i.mode === 'present' && d.presenting)).length;
  return (
    <Screen
      title="Presenting"
      back={back}
      width="readable"
      status={<Status tone={d.presenting ? 'warn' : 'ok'}>{d.presenting ? `On · ${hidden} hidden` : 'Off'}</Status>}
    >
      <Group footer="Alt+Shift+P from any page, or a triple click on the hub’s name, turns it on or off. Hidden pages answer “not found”.">
        <SwitchRow
          title="Presenting"
          checked={d.presenting}
          onCheckedChange={(on) => void act('/api/display/presenting', { on }, { quiet: true })}
        />
      </Group>
      {d.groups.map((g) => (
        <Group key={g.name} header={g.name}>
          {g.items.map((i) => (
            <Row
              key={i.key}
              title={i.label}
              trailing={
                <ChipMenu
                  label={i.label}
                  value={i.mode}
                  options={MODES}
                  onChange={(v) => void act('/api/display/mode', { key: i.key, value: v }, { quiet: true })}
                />
              }
            />
          ))}
        </Group>
      ))}
    </Screen>
  );
}
