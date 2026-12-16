import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { useFeedback } from '@/shared/hooks/feedback';
import { api, postFor } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import type {
  Reply as DocketReply,
  Board as DocketBoard,
  ClosedPage as DocketClosedPage,
  Issue as DocketIssue,
  IssueCard as DocketCard,
} from '@agentlab/core/docket';

/** The boards the viewer is on, with their counts (and, for an admin, the counts of the others). */
export const useDocketBoards = () =>
  useQuery({ queryKey: ['docket', 'boards'], queryFn: api.docketBoards, refetchInterval: every(15_000) });

/** One board whole: its statuses, members, issues (open, and closed in the last two weeks) and settings, as the viewer
 * may see them. `ref` is its key or id; '' reads nothing (no board yet). Each read asks with the version it has, so
 * an unchanged board costs a 304. */
export function useDocketBoard(ref: string) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['docket', 'board', ref],
    queryFn: () => api.docketBoard(ref, qc.getQueryData<DocketBoard>(['docket', 'board', ref])),
    enabled: ref !== '',
    refetchInterval: every(5000),
    retry: false,
  });
}

/** Board `board`'s closed issues older than its window, 50 a page from `start` (its `closed.next`), once `on`. */
export const useDocketClosed = (board: string, start: string, on: boolean) =>
  useInfiniteQuery({
    queryKey: ['docket', 'closed', board],
    queryFn: ({ pageParam }) => api.docketClosed(board, pageParam),
    initialPageParam: start,
    getNextPageParam: (last) => last.next || undefined,
    enabled: on && start !== '',
    retry: false,
  });

/** Puts a file on board `board` (and links it to `issue` when given), saying how far it is; once linked, the issue is
 * read again. Rejects with Docket's reason. */
export function useDocketUpload(board: string) {
  const qc = useQueryClient();
  return useCallback(
    async (file: File, issue: string | undefined, onProgress: (done: number) => void) => {
      const made = await api.docketUpload({ board, ...(issue ? { issue } : {}) }, file, onProgress);
      if (made.attached) void qc.invalidateQueries({ queryKey: ['docket', 'issue'] });
      return made;
    },
    [qc, board],
  );
}

/** The ids of board `board`'s issues whose description or comments hold `words` (two letters at least). */
export const useDocketSearch = (board: string, words: string) =>
  useQuery({
    queryKey: ['docket', 'search', board, words],
    queryFn: () => api.docketSearch(board, words),
    enabled: board !== '' && words.length >= 2,
    staleTime: 30_000,
    retry: false,
  });

/** Board `board`'s archived issues, while its Archived page is open. */
export const useDocketArchived = (board: string) =>
  useQuery({ queryKey: ['docket', 'archived', board], queryFn: () => api.docketArchived(board), retry: false });

/** Starts reading board `ref` ahead of its page, without re-rendering the caller as the read goes on. */
export function usePrefetchBoard(ref: string) {
  const qc = useQueryClient();
  useEffect(() => {
    if (ref)
      qc.query({
        queryKey: ['docket', 'board', ref],
        queryFn: () => api.docketBoard(ref, qc.getQueryData<DocketBoard>(['docket', 'board', ref])),
        retry: false,
      }).catch(() => undefined); // its page says why it failed
  }, [ref, qc]);
}

/** One issue whole (its comments, history, companion runs, relations, sub-issues and jobs) while its panel is open;
 * `ref` is its id or its identifier. */
export const useDocketIssue = (ref: string | null) =>
  useQuery({
    queryKey: ['docket', 'issue', ref],
    queryFn: () => api.docketIssue(ref ?? ''),
    enabled: ref !== null,
    refetchInterval: every(5000),
    retry: false,
  });

const ENDED = new Set(['completed', 'failed', 'cancelled']);

/** A board's import from Linear (its job, the importer's own), read each second until it ends; done, Docket's boards
 * and issues are read again. */
export function useDocketImport(job: string) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['docket', 'import', job],
    queryFn: () => api.docketImportJob(job),
    refetchInterval: (q) => (ENDED.has(q.state.data?.job.state ?? '') ? false : 1000),
  });
  const done = query.data?.job.state === 'completed';
  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: ['docket'] });
  }, [done, qc]);
  return query;
}

/** The viewer's Docket inbox: mentions, replies, assignments, asks and invitations. */
export const useDocketInbox = (on = true) =>
  useQuery({ queryKey: ['docket', 'inbox'], queryFn: api.docketInbox, enabled: on, refetchInterval: every(15_000) });

/** Docket's MCP tools and the sets the viewer's agents and companions have, while the companions manager is open. */
export const useDocketTools = (on: boolean) =>
  useQuery({ queryKey: ['docket', 'tools'], queryFn: api.docketTools, enabled: on });

/** An agent's companions as its owner keeps them on the agent (role, prompt, model, connectors, tools). */
export const useAgentCompanions = (agent: string, on: boolean) =>
  useQuery({
    queryKey: ['agent-companions', agent],
    queryFn: () => api.agentCompanions(agent),
    enabled: on && agent !== '',
    retry: false,
  });

/** Saves, deletes or sets the tools of one of the viewer's agent's companions (kept on the agent; Docket hears of
 * it from there). Resolves true once done; a refusal is toasted, or rejected with when `rethrow`. */
export type CompanionAct = (
  what: 'save' | 'delete' | 'tools',
  body: Record<string, unknown>,
  rethrow?: boolean,
) => Promise<boolean>;

export function useCompanionAct(agent: string): CompanionAct {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (what, body, rethrow = false) => {
      try {
        await postFor(`/api/agents/${agent}/companions/${what}`, body);
        void qc.invalidateQueries({ queryKey: ['agent-companions', agent] });
        void qc.invalidateQueries({ queryKey: ['docket'] });
        return true;
      } catch (e) {
        if (rethrow) throw e;
        toast((e as Error).message, true);
        return false;
      }
    },
    [qc, toast, agent],
  );
}

/** The board with `card` (an action's reply) in place of its old copy, or added when it is new to the board. */
export const withCard = (d: DocketBoard, card: DocketCard): DocketBoard => {
  if (card.board !== d.board.id) return d;
  if (card.archived) return { ...d, issues: d.issues.filter((c) => c.id !== card.id) };
  const old = d.issues.some((c) => c.id === card.id);
  return { ...d, issues: old ? d.issues.map((c) => (c.id === card.id ? card : c)) : [...d.issues, card] };
};

/** The older closed pages with `card` in place of its old copy (gone when archived); a card not on them stays off. */
const withOlderCard = (old: InfiniteData<DocketClosedPage>, card: DocketCard): InfiniteData<DocketClosedPage> => ({
  ...old,
  pages: old.pages.map((p) => ({
    ...p,
    issues: card.archived
      ? p.issues.filter((c) => c.id !== card.id)
      : p.issues.map((c) => (c.id === card.id ? card : c)),
  })),
});

export interface ActOptions {
  shown?: (d: DocketBoard) => DocketBoard; // the board's change, shown at once
  issue?: { ref: string; shown: (i: DocketIssue) => DocketIssue }; // the open issue's change, shown at once
  quiet?: boolean;
  rethrow?: boolean;
}

/** One of Docket's changes: its path (contracts' docket.ts) and what it sends. */
export type DocketAct = (path: string, body: Record<string, unknown>, opts?: ActOptions) => Promise<DocketReply | null>;

/** Sends one of the viewer's changes on board `board` (its key, as the board's query has it). `shown` changes the
 * board at once (an optimistic move) and `issue` the open issue (a new comment); both are put back when Docket
 * refuses. Its word is toasted unless `quiet`. Resolves to its reply, or null when it refused (said in a toast;
 * `rethrow` rejects with it instead, for a caller that says it itself). */
export function useDocketAct(board: string): DocketAct {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (path, body, opts = {}) => {
      const key = ['docket', 'board', board];
      const issueKey = ['docket', 'issue', opts.issue?.ref];
      const before = qc.getQueryData<DocketBoard>(key);
      const issueBefore = opts.issue ? qc.getQueryData<DocketIssue>(issueKey) : undefined;
      if (opts.shown && before) {
        await qc.cancelQueries({ queryKey: key });
        qc.setQueryData(key, opts.shown(before));
      }
      if (opts.issue && issueBefore) {
        await qc.cancelQueries({ queryKey: issueKey });
        qc.setQueryData(issueKey, opts.issue.shown(issueBefore));
      }
      try {
        const reply = await api.docketAct(path, body);
        const card = 'issue' in reply ? reply.issue : null;
        if (!opts.quiet && reply.message) toast(reply.message, false, card?.stage === 'stopping');
        if (card) {
          // the card is in already: the board itself is read again when the live stream says Docket changed
          qc.setQueryData<DocketBoard>(key, (d) => d && withCard(d, card));
          qc.setQueryData<InfiniteData<DocketClosedPage>>(
            ['docket', 'closed', board],
            (old) => old && withOlderCard(old, card),
          );
          void qc.invalidateQueries({ queryKey: ['docket', 'boards'] });
          void qc.invalidateQueries({ queryKey: ['docket', 'inbox'] });
          void qc.invalidateQueries({ queryKey: ['docket', 'issue'] });
        } else if (path === 'read-inbox') void qc.invalidateQueries({ queryKey: ['docket', 'inbox'] });
        else void qc.invalidateQueries({ queryKey: ['docket'] });
        return reply;
      } catch (e) {
        if (opts.shown && before) qc.setQueryData(key, before);
        if (opts.issue && issueBefore) qc.setQueryData(issueKey, issueBefore);
        if (opts.rethrow) throw e;
        toast((e as Error).message, true);
        return null;
      }
    },
    [qc, toast, board],
  );
}
