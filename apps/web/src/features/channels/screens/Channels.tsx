import { useState } from 'react';
import { useChannels } from '@/shared/api/queries';
import type { ChannelsPage } from '@agentlab/core/hub-system';
import { byApp, channelDetail, lifePill } from '@/shared/utils/channels';
import {
  useFolded,
  GlyphTile,
  page as pageLink,
  press,
  Screen,
  Button,
  EmptyState,
  FoldingGroup,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
} from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
import { AddChannelSheet } from './channelSheets';
import { CompanionsOrChannels } from '@/features/companions';

/** Your channels by app, each app a group you can fold; Add a channel right under them. */
function Mine({ page, onAdd }: { page: ChannelsPage; onAdd: () => void }) {
  const [folded, fold] = useFolded('channels');
  return (
    <>
      {byApp(page).map((g) => (
        <FoldingGroup
          key={g.app}
          header={g.name}
          count={g.channels.length}
          open={!folded.has(g.app)}
          onOpenChange={(open) => {
            fold(g.app, !open);
          }}
        >
          {g.channels.map((c) => {
            const [word, tone] = lifePill(c.state);
            return (
              <Row
                key={c.id}
                icon={<AppTile app={c.app} />}
                title={c.label}
                detail={channelDetail(c)}
                trailing={
                  <Status tone={tone} toned={c.state !== 'live'} live={c.state === 'connecting'}>
                    {word}
                  </Status>
                }
                chevron
                render={pageLink(`/channels/${c.id}`)}
              />
            );
          })}
        </FoldingGroup>
      ))}
      <Group>
        <Row icon={<GlyphTile icon="plus" />} title="Add a channel" variant="action" render={press(onAdd)} />
      </Group>
    </>
  );
}

/** Where your companions reach people: your channels, one per chat app account, grouped by app; an admin also sees
 * everyone else's, app and state only. */
export default function Channels() {
  const query = useChannels();
  const [adding, setAdding] = useState(false);
  const add = () => {
    setAdding(true);
  };
  const data = query.data;
  return (
    <Screen title="Channels" menu={data ? [{ label: 'Add a channel', icon: 'plus', onSelect: add }] : undefined}>
      <CompanionsOrChannels value="channels" />
      {query.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t load your channels">
          {query.error.message}
        </EmptyState>
      ) : !data ? (
        <SkeletonRows count={4} />
      ) : (
        <>
          {!data.reachable && (
            <Group>
              <Row
                icon={<GlyphTile icon="alert" tone="warn" />}
                title="Your channels service isn’t answering"
                detail="States show once it is back."
                wrap
              />
            </Group>
          )}
          {data.mine.length === 0 ? (
            <EmptyState
              icon={<Icon name="hash" />}
              title="No channels yet"
              action={
                <Button variant="filled" onClick={add}>
                  Add a channel
                </Button>
              }
            >
              A channel is a chat app account your companions answer on: a Slack bot, your WhatsApp.
            </EmptyState>
          ) : (
            <Mine page={data} onAdd={add} />
          )}
          {data.others.length > 0 && (
            <Group header="Other people">
              {data.others.map((c) => {
                const [word, tone] = lifePill(c.state);
                return (
                  <Row
                    key={c.id}
                    icon={<AppTile app={c.app} />}
                    title={c.owner}
                    detail={[data.apps.find((a) => a.id === c.app)?.name ?? c.app, c.reason]
                      .filter(Boolean)
                      .join(' · ')}
                    trailing={
                      <Status tone={tone} toned={c.state !== 'live'}>
                        {word}
                      </Status>
                    }
                  />
                );
              })}
            </Group>
          )}
          <AddChannelSheet apps={data.apps} open={adding} onOpenChange={setAdding} />
        </>
      )}
    </Screen>
  );
}
