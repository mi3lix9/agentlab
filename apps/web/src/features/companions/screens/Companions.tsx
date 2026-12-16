import { useNav } from '@/shared/api/queries';
import { chatApp } from '@/shared/utils/companion';
import { plural } from '@/shared/utils/format';
import { AppTile } from '@/shared/components/AppTile';
import { Count, EmptyState, Group, Icon, Row, SkeletonRows, Status, page, Screen } from '@agentlab/ui';
import { CompanionsOrChannels, useCompanionList } from './kinds';

export default function Companions() {
  const { list, loading } = useCompanionList();
  const nav = useNav().data;
  const waitingOf = (name: string) =>
    nav?.agents.flatMap((a) => a.companions).find((c) => c.name === name)?.waiting ?? 0;
  const live = list.filter((c) => c.live).length;
  const mine = list.filter((c) => c.mine);
  const others = list.filter((c) => !c.mine);
  const row = (c: (typeof list)[number]) => {
    const waiting = waitingOf(c.name);
    return (
      <Row
        key={c.name}
        icon={<AppTile app={c.app ?? c.apps[0] ?? ''} />}
        title={c.display}
        detail={[c.apps.map((a) => chatApp(a).name).join(', '), c.agent].join(' · ')}
        trailing={
          waiting ? (
            <Count n={waiting} capsule label={`${plural(waiting, 'thing')} waiting on you`} />
          ) : (
            <Status tone={c.live ? 'ok' : 'bad'}>{c.live ? 'Live' : 'Offline'}</Status>
          )
        }
        chevron
        render={page(`/companions/${c.name}`)}
      />
    );
  };
  return (
    <Screen
      title="Companions"
      status={
        !loading &&
        list.length > 0 && (
          <Status tone={live === list.length ? 'ok' : 'warn'}>{`${live} of ${list.length} live`}</Status>
        )
      }
    >
      <CompanionsOrChannels value="companions" />
      {loading ? (
        <SkeletonRows count={3} />
      ) : list.length === 0 ? (
        <EmptyState icon={<Icon name="chat" />} title="No companions yet">
          A companion answers for your agent in Slack, Telegram or WhatsApp.
        </EmptyState>
      ) : (
        <>
          <Group header={others.length ? 'Yours' : undefined}>{mine.map(row)}</Group>
          {others.length > 0 && (
            <Group header="Others" footer="You see whether they're live, never their chats.">
              {others.map(row)}
            </Group>
          )}
        </>
      )}
    </Screen>
  );
}
