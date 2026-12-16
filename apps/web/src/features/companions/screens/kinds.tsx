import { useNavigate } from 'react-router';
import { useAgents } from '@/shared/api/queries';
import { SegmentedControl, SegmentedControlItem } from '@agentlab/ui';

const PATHS = { companions: '/companions', channels: '/channels', people: '/people' } as const;

/** Companions, Channels and People share a tab: who helps you, where they reach you, and who they reach. */
export function CompanionsOrChannels({ value }: { value: keyof typeof PATHS }) {
  const navigate = useNavigate();
  return (
    <SegmentedControl
      aria-label="Show"
      value={value}
      onValueChange={(v) => {
        // a view of the same tab, as a segmented control is: it leaves no entry to go back through
        void navigate(PATHS[v as keyof typeof PATHS], { replace: true });
      }}
    >
      <SegmentedControlItem value="companions">Companions</SegmentedControlItem>
      <SegmentedControlItem value="channels">Channels</SegmentedControlItem>
      <SegmentedControlItem value="people">People</SegmentedControlItem>
    </SegmentedControl>
  );
}

/** Every companion the viewer sees, with its agent, from the agents list. */
export function useCompanionList() {
  const agents = useAgents();
  const list = (agents.data?.agents ?? []).flatMap((a) =>
    (a.companions ?? []).map((c) => ({ ...c, agent: a.name, mine: a.mine === true })),
  );
  return { list, loading: agents.isPending };
}
