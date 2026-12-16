import { useServices } from '@/shared/api/queries';
import type { Container, Stack } from '@agentlab/core/hub-parts';
import { capitalize, plural } from '@/shared/utils/format';
import { isCompanionStack } from '@/features/stacks/utils/stacks';
import { EmptyState, Group, Icon, SkeletonRows, Status, AgentMark, GlyphTile, Screen } from '@agentlab/ui';
import { ContainerRow, stackTitle } from './containers';

const back = { label: 'System', to: '/system' };

/** What a container is called inside its agent's group: its service, or its companion's role. */
function nameIn(s: Stack, c: Container) {
  const many = s.containers.length > 1;
  if (isCompanionStack(s) && s.role) return many ? `${capitalize(s.role)} · ${c.service}` : capitalize(s.role);
  if (!s.profile) return many ? `${s.label} · ${c.service}` : s.label;
  return c.service;
}

const markOf = (s: Stack) =>
  isCompanionStack(s) ? (
    <GlyphTile icon="chat" />
  ) : s.profile ? (
    <AgentMark name={s.profile} size="small" />
  ) : (
    <GlyphTile icon="server" />
  );

/** Every container the machine runs: anything not healthy first, then each agent with its companions, then the rest. */
export default function Services() {
  const read = useServices();
  const d = read.data;
  if (!d)
    return (
      <Screen title="Services" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read services">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={8} />
        )}
      </Screen>
    );
  const all = [...d.domains.flatMap((x) => x.stacks), ...d.other];
  const containers = all.flatMap((s) => s.containers.map((c) => ({ s, c })));
  const sick = containers.filter(({ c }) => !c.healthy);
  return (
    <Screen
      title="Services"
      back={back}
      status={
        all.length > 0 && (
          <Status tone={sick.length ? 'bad' : 'ok'}>
            {sick.length ? `${sick.length} not healthy` : `All ${plural(containers.length, 'container')} healthy`}
          </Status>
        )
      }
    >
      {!all.length ? (
        <EmptyState icon={<Icon name="clock" />} title="Waiting for the watcher">
          Service health shows here within a minute.
        </EmptyState>
      ) : (
        <>
          {sick.length > 0 && (
            <Group header="Not healthy" footer="Its logs say why. A restart is back in seconds.">
              {sick.map(({ s, c }) => (
                <ContainerRow key={c.name} stack={s} c={c} title={`${stackTitle(s)} · ${c.service}`} icon={markOf(s)} />
              ))}
            </Group>
          )}
          {d.domains.map((x) => (
            <Group key={x.profile} header={x.profile}>
              {x.stacks.flatMap((s) =>
                s.containers.map((c) => (
                  <ContainerRow key={c.name} stack={s} c={c} title={nameIn(s, c)} icon={markOf(s)} />
                )),
              )}
            </Group>
          ))}
          {d.other.length > 0 && (
            <Group header="Infrastructure" footer="The hub, its gateway and anything else on the machine.">
              {d.other.flatMap((s) =>
                s.containers.map((c) => (
                  <ContainerRow key={c.name} stack={s} c={c} title={nameIn(s, c)} icon={markOf(s)} />
                )),
              )}
            </Group>
          )}
        </>
      )}
    </Screen>
  );
}
