import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { Container, Stack } from '@agentlab/core/hub-parts';
import { capitalize, containerLabel } from '@/shared/utils/format';
import { healthWord, isCompanionStack, readStatus, useContainerRestart } from '@/features/stacks/utils/stacks';
import { useCanSee } from '@/shared/hooks/useCanSee';
import { Row, Status, AgentMark, GlyphTile, RowMenu } from '@agentlab/ui';
import { useLogs } from '@/features/stacks/hooks/logs';
import { useAct } from '@/shared/hooks/act';

/** A stack's name for people: the agent, its companion's role, or the stack's own label. */
export const stackTitle = (s: Stack) =>
  s.profile && isCompanionStack(s) && s.role ? `${capitalize(s.role)} · ${s.profile}` : (s.profile ?? s.label);

export const stackMark = (s: Stack) => (s.profile ? <AgentMark name={s.profile} /> : <GlyphTile icon="server" />);

/** One container: its health in a word, how long it's been up, and Logs, Restart… and Config behind its •••. */
export function ContainerRow({
  stack,
  c,
  title,
  icon,
}: {
  stack: Stack;
  c: Container;
  title?: string;
  icon?: ReactNode;
}) {
  const restart = useContainerRestart(c);
  const logs = useLogs();
  const act = useAct();
  const canSee = useCanSee();
  const navigate = useNavigate();
  const word = healthWord(c, restart.state);
  const tone = restart.state === 'restarting' ? 'info' : restart.state === 'down' || !c.healthy ? 'bad' : 'ok';
  const name = title ?? c.service;
  const actions = [
    {
      label: 'Logs',
      icon: 'terminal',
      onSelect: () => {
        logs(c.name);
      },
    },
    ...(stack.id === 'coolify'
      ? []
      : [
          {
            label: 'Restart…',
            icon: 'restart',
            disabled: restart.state === 'restarting',
            onSelect: () => {
              void act(
                '/api/services/restart',
                { name: c.name },
                {
                  confirm: {
                    title: `Restart ${containerLabel(c.name)}?`,
                    text:
                      stack.role === 'agent'
                        ? 'Running chats stop; they can be continued after.'
                        : 'It’s back in a few seconds.',
                    confirm: 'Restart',
                  },
                },
              ).then((ok) => {
                if (ok) restart.begin();
              });
            },
          },
        ]),
    ...(stack.id !== 'coolify' && stack.id !== 'other' && canSee('/config')
      ? [
          {
            label: 'Config',
            icon: 'gear',
            onSelect: () => void navigate(`/config/${stack.id}`),
          },
        ]
      : []),
  ];
  return (
    <Row
      icon={icon}
      title={name}
      detail={readStatus(c).uptime}
      trailing={
        <>
          <Status tone={tone} live={restart.state === 'restarting'}>
            {word}
          </Status>
          <RowMenu label={`${name}: actions`} actions={actions} />
        </>
      }
    />
  );
}
