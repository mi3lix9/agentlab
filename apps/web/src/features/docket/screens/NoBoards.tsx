// No board yet: the ways to start one; and, for an admin, the boards they are not on.

import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { Boards as DocketBoards } from '@agentlab/core/docket';
import { plural } from '@/shared/utils/format';
import { Button, EmptyState, Group, Icon, Row, GlyphTile, Inline, Screen } from '@agentlab/ui';
import { ArchivedBoards } from './BoardEnds';
import { NewBoard, type Kind } from './sheets';

/** No board yet: what a board is, and the ways to start one: a team's, a private one, or one from Linear. */
export function NoBoards({ all, making, onMade }: { all: DocketBoards; making: boolean; onMade: () => void }) {
  const navigate = useNavigate();
  const [kind, setKind] = useState<Kind | null>(making ? 'team' : null);
  return (
    <Screen title="Docket">
      <EmptyState
        icon={<Icon name="board" />}
        title="No boards yet"
        action={
          <Inline gap="sm" wrap justify="center">
            <Button
              variant="filled"
              onClick={() => {
                setKind('team');
              }}
            >
              New team board
            </Button>
            <Button
              variant="gray"
              onClick={() => {
                setKind('private');
              }}
            >
              New private board
            </Button>
            <Button variant="gray" onClick={() => void navigate('/docket?import=linear')}>
              Import from Linear
            </Button>
          </Inline>
        }
      >
        A team board is shared with the people you add; a private one is only yours. Agents work issues on either, and
        either can bring a team over from Linear.
      </EmptyState>
      {all.archived.length > 0 && <ArchivedBoards archived={all.archived} header="Archived boards" />}
      <OtherBoards others={all.others} />
      <NewBoard
        kind={kind}
        onClose={() => {
          setKind(null);
          onMade();
        }}
      />
    </Screen>
  );
}

const countsLine = (c: DocketBoards['others'][number]['counts']) =>
  [plural(c.open, 'open issue'), c.working ? `${c.working} in progress` : '', c.waiting ? `${c.waiting} waiting` : '']
    .filter(Boolean)
    .join(' · ');

/** For an admin: the cluster's boards they are not on, as counts only (a private board never shows its name). */
export function OtherBoards({ others }: { others: DocketBoards['others'] }) {
  if (!others.length) return null;
  return (
    <Group header="Other boards" footer="You are not on these: counts only.">
      {others.map((b) => (
        <Row
          key={b.id}
          icon={<GlyphTile icon={b.kind === 'private' ? 'lock' : 'board'} />}
          title={b.label}
          detail={countsLine(b.counts)}
        />
      ))}
    </Group>
  );
}
