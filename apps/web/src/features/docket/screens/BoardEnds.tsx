// How a board ends, for its owners: archived (off everyone's boards until an owner restores it) or deleted for good
// once its key is typed; and the archived boards they own, to restore or delete.

import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketAct } from '@/features/docket/api/docket';
import type {
  ArchivedBoard as DocketArchivedBoard,
  Board as DocketBoard,
  BoardKind as DocketBoardKind,
} from '@agentlab/core/docket';
import { deleteLines, namesBoard } from '@/features/docket/utils/docket';
import { useFeedback } from '@/shared/hooks/feedback';
import { plural } from '@/shared/utils/format';
import { EmptyState, Group, Icon, Row, GlyphTile, PageSheet, RowMenu, TypedConfirm } from '@agentlab/ui';

/** The board a delete asks about; `issues` when known. */
export interface Doomed {
  id: string;
  key: string;
  name: string;
  kind: DocketBoardKind;
  linear: boolean;
  issues?: number;
}

export const doomedOf = ({ board }: DocketBoard): Doomed => ({
  id: board.id,
  key: board.key,
  name: board.name,
  kind: board.kind,
  linear: board.linear.state !== 'off',
});

/** Archive board…: asks, archives, and goes to Docket's first board. */
export function useArchiveBoard(): (b: { id: string; name: string }) => Promise<void> {
  const { confirm } = useFeedback();
  const act = useDocketAct('');
  const navigate = useNavigate();
  return async (b) => {
    const ok = await confirm(
      `Archive ${b.name}? It leaves everyone’s boards, its issues with it. Its owners restore it from Archived boards; nothing in Linear changes.`,
      { action: 'Archive' },
    );
    if (ok && (await act('archive-board', { board: b.id }))) void navigate('/docket', { replace: true });
  };
}

/** Delete board…: what goes, then its key typed; deleted, Docket's first board shows. */
export function DeleteBoard({ board, onClose }: { board: Doomed | null; onClose: () => void }) {
  const act = useDocketAct('');
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  // the last board asked about stays while the dialog closes
  const [shown, setShown] = useState(board);
  if (board && board.id !== shown?.id) setShown(board);
  const b = board ?? shown;
  return (
    <TypedConfirm
      open={board !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Delete ${b?.key ?? 'board'}?`}
      text={b ? deleteLines(b) : []}
      word={b?.key ?? ''}
      field="Board key"
      action="Delete"
      accepts={(typed) => !!b && namesBoard(b, typed)}
      busy={busy}
      onConfirm={(typed) => {
        if (!b) return;
        setBusy(true);
        void act('delete-board', { board: b.id, confirm: typed }).then((reply) => {
          setBusy(false);
          if (!reply) return;
          onClose();
          void navigate('/docket', { replace: true });
        });
      }}
    />
  );
}

/** The archived boards the viewer owns: Restore brings one back, Delete… removes it for good. */
export function ArchivedBoards({
  archived,
  header,
  onRestored,
}: {
  archived: DocketArchivedBoard[];
  /** The group's title, where nothing above names it. */
  header?: string;
  onRestored?: () => void;
}) {
  const act = useDocketAct('');
  const navigate = useNavigate();
  const [doomed, setDoomed] = useState<Doomed | null>(null);
  const restore = async (b: DocketArchivedBoard) => {
    if (!(await act('restore-board', { board: b.id }))) return;
    onRestored?.();
    void navigate(`/docket/${b.key}`);
  };
  return (
    <>
      <Group header={header} footer="Only their owners see archived boards.">
        {archived.map((b) => (
          <Row
            key={b.id}
            icon={<GlyphTile icon={b.kind === 'private' ? 'lock' : 'archive'} />}
            title={b.name}
            detail={[b.key, plural(b.issues, 'issue'), b.linear ? 'Linear' : ''].filter(Boolean).join(' · ')}
            trailing={
              <RowMenu
                label={`${b.name}: actions`}
                actions={[
                  { label: 'Restore', icon: 'undo', onSelect: () => void restore(b) },
                  {
                    label: 'Delete board…',
                    icon: 'trash',
                    danger: true,
                    onSelect: () => {
                      setDoomed(b);
                    },
                  },
                ]}
              />
            }
          />
        ))}
      </Group>
      <DeleteBoard
        board={doomed}
        onClose={() => {
          setDoomed(null);
        }}
      />
    </>
  );
}

/** Archived boards as a page over the board list. */
export function ArchivedSheet({
  open,
  onOpenChange,
  archived,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  archived: DocketArchivedBoard[];
}) {
  return (
    <PageSheet open={open} onOpenChange={onOpenChange} title="Archived boards">
      {archived.length ? (
        <ArchivedBoards
          archived={archived}
          onRestored={() => {
            onOpenChange(false);
          }}
        />
      ) : (
        <EmptyState icon={<Icon name="archive" />} title="No archived boards">
          Boards you archive wait here until you restore or delete them.
        </EmptyState>
      )}
    </PageSheet>
  );
}
