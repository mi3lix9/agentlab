import { useParams } from 'react-router';
import { useConfigFile, useConfigs } from '@/shared/api/queries';
import type { ConfigRow } from '@agentlab/core/hub-system';
import { ago, capitalize, plural } from '@/shared/utils/format';
import { isCompanionStack } from '@/features/stacks/utils/stacks';
import {
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  AgentMark,
  BarButton,
  Console,
  GlyphTile,
  page,
  press,
  Screen,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';
import { EventGroup } from '@/shared/components/events';

const composePath = (id: string) => `rendered/compose/${id}/docker-compose.yml`;

const nameOf = (s: ConfigRow) => (isCompanionStack(s) && s.role ? capitalize(s.role) : (s.profile ?? s.label));

function FileRow({ s }: { s: ConfigRow }) {
  return (
    <Row
      icon={
        isCompanionStack(s) ? (
          <GlyphTile icon="chat" />
        ) : s.profile ? (
          <AgentMark name={s.profile} size="small" />
        ) : (
          <GlyphTile icon="server" />
        )
      }
      title={nameOf(s)}
      detail={`${composePath(s.id)} · ${ago(s.modified)}`}
      chevron
      render={page(`/config/${s.id}`)}
    />
  );
}

/** The compose file of every stack, rendered by agentctl from cluster.toml. */
export default function Configs() {
  const read = useConfigs();
  const d = read.data;
  const back = { label: 'System', to: '/system' };
  if (!d)
    return (
      <Screen title="Configs" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read configs">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const all = [...d.domains.flatMap((x) => x.stacks), ...d.other];
  const latest = all.reduce<ConfigRow | null>((a, s) => (!a || s.modified > a.modified ? s : a), null);
  return (
    <Screen
      title="Configs"
      back={back}
      status={
        <Status tone="ok">{`${plural(all.length, 'compose file')}${latest ? ` · rendered ${ago(latest.modified)}` : ''}`}</Status>
      }
    >
      {d.domains.map((x) => (
        <Group key={x.profile} header={x.profile}>
          {x.stacks.map((s) => (
            <FileRow key={s.id} s={s} />
          ))}
        </Group>
      ))}
      {d.other.length > 0 && (
        <Group header="Infrastructure" footer="Deploying one recreates only the services whose definition changed.">
          {d.other.map((s) => (
            <FileRow key={s.id} s={s} />
          ))}
        </Group>
      )}
      {!all.length && (
        <EmptyState icon={<Icon name="folder" />} title="No compose files yet">
          agentctl renders them from cluster.toml.
        </EmptyState>
      )}
    </Screen>
  );
}

/** One stack's compose file, read only, and Deploy. */
export function ConfigFile() {
  const { '*': id = '' } = useParams();
  const read = useConfigFile(id);
  const act = useAct();
  const d = read.data;
  const back = { label: 'Configs', to: '/config' };
  if (!d)
    return (
      <Screen title={id} back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read this config">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const warn =
    d.role === 'agent'
      ? 'Deploying recreates this agent: running chats stop; they can be continued.'
      : 'Only services whose definition changed are recreated.';
  const lines = d.text.replace(/\n$/, '').split('\n').length;
  return (
    <Screen
      title={d.label}
      back={back}
      actions={<BarButton icon="share" label="Copy" onClick={() => void copyText(d.text)} />}
      status={<Status tone="ok">{`${plural(lines, 'line')} · YAML · read only`}</Status>}
    >
      <Console label={d.path}>{d.text}</Console>
      <Group footer={`Rendered by agentctl: to change it, edit cluster.toml and run agentctl apply. ${warn}`}>
        <Row
          icon={<GlyphTile icon="send" tone="accent" />}
          title="Deploy"
          variant="action"
          render={press(() => {
            void act(
              '/api/config/deploy',
              { id: d.id },
              { confirm: { title: `Deploy ${d.id}?`, text: warn, confirm: 'Deploy' } },
            );
          })}
        />
        <Row icon={<GlyphTile icon="server" />} title="Services" chevron render={page('/services')} />
      </Group>
      <EventGroup header="Deploys" events={d.deploys} />
    </Screen>
  );
}
