import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DECISION, DECLINE_WAIT, HOLD, type DecisionState } from '@/shared/utils/decision';
import { api, post, postWord } from './client';
import type { Companion, Decision } from '@agentlab/core/hub-companions';
import { errorText } from '@agentlab/core/text-rules';
import type { Overview } from '@agentlab/core/hub';

// What the hub's pages change, optimistically: the page shows the change at once and the hub is told after.

export interface Asked {
  companion: string;
  d: Decision;
}

export interface Decisions {
  stateOf: (id: string) => DecisionState;
  errorOf: (id: string) => string;
  send: (a: Asked) => Promise<void>;
  /** Sends each in turn, each held like one Send, and says `said` once with one Undo for them all. */
  sendAll: (all: Asked[], said: string) => Promise<void>;
  decline: (a: Asked) => void;
  startChange: (a: Asked) => void;
  cancelChange: (a: Asked) => void;
  submitChange: (a: Asked, text: string) => Promise<void>;
  undo: (a: Asked) => Promise<void>;
  retry: (a: Asked) => void;
}

/** The owner's decisions as state machines (lib/decision.ts), keyed by decision id. */
export function useDecisions(
  onSaid: (text: string, a: Asked, undo?: () => void) => void,
  onFailed: (why: string) => void,
): Decisions {
  const qc = useQueryClient();
  const [states, setStates] = useState<Record<string, DecisionState>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const live = useRef(states);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    live.current = states;
  }, [states]);
  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) clearTimeout(t);
    };
  }, []);

  const stateOf = useCallback((id: string) => states[id] ?? 'waiting', [states]);
  const move = useCallback((id: string, to: DecisionState) => {
    const from = live.current[id] ?? 'waiting';
    const next = { ...live.current, [id]: DECISION.to(from, to) };
    live.current = next;
    setStates(next);
  }, []);
  const refresh = useCallback(
    (name: string) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['overview'] }),
        qc.invalidateQueries({ queryKey: ['companion', name] }),
        qc.invalidateQueries({ queryKey: ['nav'] }),
      ]),
    [qc],
  );
  const fail = useCallback(
    (id: string, e: unknown) => {
      const why = errorText(e);
      setErrors((x) => ({ ...x, [id]: why }));
      move(id, 'failed');
      onFailed(why);
    },
    [move, onFailed],
  );

  const undo = useCallback(
    async ({ companion, d }: Asked) => {
      const now = live.current[d.id];
      if (now === 'declining') {
        clearTimeout(timers.current.get(d.id));
        move(d.id, 'waiting');
        return;
      }
      if (now !== 'held') return;
      clearTimeout(timers.current.get(d.id));
      move(d.id, 'undoing');
      try {
        await post(`/api/companions/${companion}/undo`, { id: d.id });
        move(d.id, 'waiting');
      } catch (e) {
        fail(d.id, e);
      }
    },
    [move, fail],
  );

  // the hub holds a yes for HOLD before it acts: true once it took it
  const approve = useCallback(
    async (a: Asked) => {
      move(a.d.id, 'sending');
      try {
        await post(`/api/companions/${a.companion}/decide`, { id: a.d.id, approve: true });
      } catch (e) {
        fail(a.d.id, e);
        return false;
      }
      move(a.d.id, 'held');
      timers.current.set(
        a.d.id,
        setTimeout(() => {
          move(a.d.id, 'done');
          void refresh(a.companion);
        }, HOLD),
      );
      return true;
    },
    [move, fail, refresh],
  );

  const send = useCallback(
    async (a: Asked) => {
      if (await approve(a)) onSaid(a.d.yes || 'Sent', a, () => void undo(a));
    },
    [approve, onSaid, undo],
  );

  const sendAll = useCallback(
    async (all: Asked[], said: string) => {
      const sent: Asked[] = [];
      // one at a time, as the hub holds each like a single Send
      for (const a of all) if (await approve(a)) sent.push(a);
      const [first] = sent;
      if (!first) return;
      onSaid(said, first, () => {
        for (const a of sent) void undo(a);
      });
    },
    [approve, onSaid, undo],
  );

  const decline = useCallback(
    (a: Asked) => {
      move(a.d.id, 'declining');
      onSaid(a.d.no || 'Declined', a, () => void undo(a));
      timers.current.set(
        a.d.id,
        setTimeout(() => {
          move(a.d.id, 'deciding');
          post(`/api/companions/${a.companion}/decide`, { id: a.d.id, approve: false }).then(
            () => {
              move(a.d.id, 'done');
              void refresh(a.companion);
            },
            (e: unknown) => {
              fail(a.d.id, e);
            },
          );
        }, DECLINE_WAIT),
      );
    },
    [move, fail, onSaid, undo, refresh],
  );

  const submitChange = useCallback(
    async (a: Asked, text: string) => {
      move(a.d.id, 'submitting');
      try {
        const said = await post(`/api/companions/${a.companion}/change`, { id: a.d.id, text });
        move(a.d.id, 'done');
        onSaid(said, a);
        void refresh(a.companion);
      } catch (e) {
        fail(a.d.id, e);
      }
    },
    [move, fail, onSaid, refresh],
  );

  return {
    stateOf,
    errorOf: (id) => errors[id] ?? '',
    send,
    sendAll,
    decline,
    startChange: (a) => {
      move(a.d.id, 'changing');
    },
    cancelChange: (a) => {
      move(a.d.id, 'waiting');
    },
    submitChange,
    undo,
    retry: (a) => {
      move(a.d.id, 'waiting');
    },
  };
}

/** What the hub's search finds for `words` (two letters at least), while `on`. */
export const useSearch = (words: string, on: boolean) =>
  useQuery({
    queryKey: ['search', words],
    queryFn: () => api.search(words),
    enabled: on && words.length >= 2,
    staleTime: 30_000,
  });

/** Puts an inbox row off until `until` (epoch ms), or brings it back (0). */
export function useLater() {
  const qc = useQueryClient();
  return useCallback(
    async (key: string, until: number) => {
      await post('/api/inbox/snooze', { key, until });
      await qc.invalidateQueries({ queryKey: ['overview'] });
    },
    [qc],
  );
}

/** A Docket notice on Needs you read, unread again or dismissed: shown at once, put back when Docket refuses. */
export function useNotice() {
  const qc = useQueryClient();
  return useCallback(
    async (id: number, change: { read: boolean } | 'dismiss') => {
      const before = qc.getQueryData<Overview>(['overview']);
      await qc.cancelQueries({ queryKey: ['overview'] });
      qc.setQueryData<Overview>(['overview'], (o) => {
        if (!o?.needs) return o;
        const needs =
          change === 'dismiss'
            ? o.needs.filter((n) => n.notice?.id !== id)
            : o.needs.map((n) => (n.notice?.id === id ? { ...n, notice: { id, read: change.read } } : n));
        return { ...o, needs };
      });
      try {
        await (change === 'dismiss'
          ? post('/api/docket/dismiss-notice', { notice: id })
          : post('/api/docket/mark-notice', { notice: id, read: change.read }));
      } catch (e) {
        qc.setQueryData(['overview'], before);
        throw e;
      }
      void qc.invalidateQueries({ queryKey: ['docket', 'inbox'] });
    },
    [qc],
  );
}

/** Turns one of a companion's channel features on or off (or sets its word): shown at once, put back on a refusal. */
export function useChannelFeature(companion: string) {
  const qc = useQueryClient();
  return useCallback(
    async (app: string, key: string, value: unknown) => {
      const query = ['companion', companion];
      const before = qc.getQueryData<Companion>(query);
      if (before)
        qc.setQueryData<Companion>(query, {
          ...before,
          apps: before.apps.map((a) =>
            a.id === app ? { ...a, features: a.features.map((f) => (f.key === key ? { ...f, value } : f)) } : a,
          ),
        });
      try {
        return await post(`/api/companions/${companion}/feature`, { app, key, value });
      } catch (e) {
        if (before) qc.setQueryData(query, before);
        throw e;
      } finally {
        void qc.invalidateQueries({ queryKey: query });
      }
    },
    [qc, companion],
  );
}

/** A companion action (restart, pause a channel…): resolves to the hub's word. */
export function useCompanionAction(companion: string) {
  const qc = useQueryClient();
  return useCallback(
    async (what: string, body: Record<string, unknown> = {}) => {
      const said = await post(`/api/companions/${companion}/${what}`, body);
      void qc.invalidateQueries({ queryKey: ['companion', companion] });
      return said;
    },
    [qc, companion],
  );
}

/** Tells the hub to do something (`url` under /api), then reads everything shown again: resolves to the hub's word. */
export function usePost() {
  const qc = useQueryClient();
  return useCallback(
    async (url: string, body: Record<string, unknown> = {}) => {
      const said = await post(url, body);
      void qc.invalidateQueries();
      return said;
    },
    [qc],
  );
}

/** As `usePost`, for an action whose word is a refusal when it has one: resolves to it, '' when it said none. */
export function usePostWord() {
  const qc = useQueryClient();
  return useCallback(
    async (url: string, body: Record<string, unknown> = {}) => {
      const said = await postWord(url, body);
      void qc.invalidateQueries();
      return said;
    },
    [qc],
  );
}

/** Restarts a container (an agent's, a companion's): resolves to the hub's word. */
export function useRestart() {
  const qc = useQueryClient();
  return useCallback(
    async (container: string) => {
      const said = await post('/api/services/restart', { name: container });
      void qc.invalidateQueries();
      return said;
    },
    [qc],
  );
}
