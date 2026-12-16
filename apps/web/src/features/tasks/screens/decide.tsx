import type { ReactNode } from 'react';
import type { Asked } from '@/shared/api/actions';
import type { Decision } from '@agentlab/core/hub-companions';
import type { ChatAppId } from '@agentlab/core/hub-parts';
import { writesSlack } from '@/shared/utils/companion';
import type { DecisionState } from '@/shared/utils/decision';
import { ago } from '@/shared/utils/format';
import { askedBy } from '@/shared/utils/inbox';
import { DecisionCard } from '@/shared/components/DecisionCard';
import { PersonMark } from '@agentlab/ui';
import { useShell } from '@/shared/hooks/shell';

const shown = (s: DecisionState) =>
  s === 'held' || s === 'declining' || s === 'deciding' || s === 'done' || s === 'undoing' ? 'other' : s;

/** One decision, decided where it shows: Needs you and the companion's own Work. `face`: who asked, their picture. */
export function Decide({
  companion,
  display,
  app,
  d,
  face,
  keys,
  more,
}: {
  companion: string;
  display: string;
  app?: ChatAppId;
  d: Decision;
  face?: string;
  keys?: boolean;
  more?: ReactNode;
}) {
  const { decisions } = useShell();
  const a: Asked = { companion, d };
  return (
    <DecisionCard
      mark={<PersonMark name={d.who || display} src={d.avatar || face || undefined} />}
      who={d.who ? `${display} · ${askedBy(d)}` : display}
      when={ago(d.at)}
      title={d.title}
      out={d.body}
      slack={writesSlack(app)}
      yes={d.yes || 'Send'}
      no={d.no || 'Decline'}
      canChange={!!d.change}
      state={shown(decisions.stateOf(d.id))}
      error={decisions.errorOf(d.id)}
      keys={keys}
      more={more}
      onSend={() => void decisions.send(a)}
      onDecline={() => {
        decisions.decline(a);
      }}
      onChange={() => {
        decisions.startChange(a);
      }}
      onCancelChange={() => {
        decisions.cancelChange(a);
      }}
      onSubmitChange={(text) => void decisions.submitChange(a, text)}
      onRetry={() => {
        decisions.retry(a);
      }}
    />
  );
}
