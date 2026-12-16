import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useActivity } from '@/shared/api/queries';
import type { ActivityFilter } from '@agentlab/core/hub-parts';
import { plural } from '@/shared/utils/format';
import { EmptyState, Group, Icon, Row, SkeletonRows, Status, ChipMenu, Inline, press, Screen } from '@agentlab/ui';
import { EventRow } from '@/shared/components/events';

const PAGE = 25; // the hub's activity page size

const FILTERS: { value: ActivityFilter; label: string }[] = [
  { value: 'all', label: 'Everything' },
  { value: 'storage', label: 'Storage' },
  { value: 'companions', label: 'Companions' },
  { value: 'agents', label: 'Agents' },
  { value: 'deploys', label: 'Deploys' },
  { value: 'failed', label: 'Failed only' },
];

/** Everything the agents, companions and the machine did, newest first, a page at a time. */
export default function Activity() {
  // System links here with ?show=failed or ?show=storage
  const [params] = useSearchParams();
  const [show, setShow] = useState<ActivityFilter>(
    () => FILTERS.find((f) => f.value === params.get('show'))?.value ?? 'all',
  );
  const [page, setPage] = useState(0);
  const read = useActivity(show, page);
  const d = read.data;
  const pages = d ? Math.max(1, Math.ceil(d.total / PAGE)) : 1;
  return (
    <Screen
      title="Activity"
      back={{ label: 'System', to: '/system' }}
      status={d && <Status tone="ok">{plural(d.total, 'event')}</Status>}
    >
      <Inline gap="sm" wrap>
        <ChipMenu
          label="Show"
          icon="filter"
          value={show}
          options={FILTERS.map((f) => ({ value: f.value, label: d ? `${f.label} · ${d.counts[f.value]}` : f.label }))}
          onChange={(v) => {
            setShow(v);
            setPage(0);
          }}
        />
      </Inline>
      {!d ? (
        read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read activity">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={10} />
        )
      ) : d.events.length ? (
        <Group footer={pages > 1 ? `Page ${d.page + 1} of ${pages}` : undefined}>
          {d.events.map((e, i) => (
            <EventRow key={`${e.at}-${i}`} e={e} source />
          ))}
          {d.page > 0 && (
            <Row
              title="Newer"
              variant="action"
              render={press(() => {
                setPage(d.page - 1);
              })}
            />
          )}
          {d.page + 1 < pages && (
            <Row
              title="Older"
              variant="action"
              render={press(() => {
                setPage(d.page + 1);
              })}
            />
          )}
        </Group>
      ) : (
        <EmptyState icon={<Icon name="clock" />} title="Nothing yet">
          {show === 'all' ? 'What happens shows here as it happens.' : 'Nothing of this kind lately.'}
        </EmptyState>
      )}
    </Screen>
  );
}
