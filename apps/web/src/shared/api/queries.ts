import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './client';
import { changing } from '@/shared/utils/channels';
import { every } from './live';
import type { TaskQuery } from '@agentlab/core/hub-companions';
import type { ActivityFilter } from '@agentlab/core/hub-parts';
import type { JobsPage, Manage } from '@agentlab/core/hub-system';
import type { JobState } from '@agentlab/core/jobs';
import type { AccountsPage } from '@agentlab/core/hub-agents';

/** Refetches the companion's page every second while `on`; `giveUp` runs after 30 s. */
export function useCompanionPoll(name: string, on: boolean, giveUp: () => void) {
  const qc = useQueryClient();
  const latest = useRef(giveUp);
  useEffect(() => {
    latest.current = giveUp;
  });
  useEffect(() => {
    if (!on) return;
    const poll = setInterval(() => {
      void qc.invalidateQueries({ queryKey: ['companion', name] });
    }, 1000);
    const stop = setTimeout(() => {
      latest.current();
    }, 30_000);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [on, qc, name]);
}

/** Asks a companion to re-read its chat channels (at most every 15 s), then polls until the list changes (max 30 s). */
export function useChannelsRefresh(name: string, channels: { id: string }[]): [boolean, () => void] {
  const ids = channels.map((c) => c.id).join(',');
  const [waiting, setWaiting] = useState<string | null>(null);
  const last = useRef(0);
  const refreshing = waiting !== null && waiting === ids;
  useCompanionPoll(name, refreshing, () => {
    setWaiting(null);
  });
  return [
    refreshing,
    () => {
      if (Date.now() - last.current < 15_000) return;
      last.current = Date.now();
      post(`/api/companions/${name}/channels`).then(
        () => {
          setWaiting(ids);
        },
        () => {
          setWaiting(null);
        },
      );
    },
  ];
}

/** How old (ms) the companion's PR list may be before opening the tab asks for a fresh one: the companion re-reads
 * it every 2 minutes on its own (bot/reviews.py PULLS_EVERY), so this only bites when it was down. */
const PULLS_STALE_MS = 300_000;

/** Shows the companion's PR list as it is, asking for a fresh one on open only when it is stale; Refresh asks, then
 * polls until a list newer than `at` arrives (max 30 s). */
export function usePullsRefresh(name: string, at: number): [boolean, () => void] {
  const [opened] = useState(at);
  const [waiting, setWaiting] = useState<number | null>(null);
  const ask = useCallback(
    (before: number) => {
      post(`/api/companions/${name}/pulls`).then(
        () => {
          setWaiting(before);
        },
        () => {
          setWaiting(null);
        },
      );
    },
    [name],
  );
  useEffect(() => {
    if (Date.now() - opened > PULLS_STALE_MS) ask(opened);
  }, [ask, opened]);
  const refreshing = waiting !== null && at <= waiting;
  useCompanionPoll(name, refreshing, () => {
    setWaiting(null);
  });
  return [
    refreshing,
    () => {
      ask(at);
    },
  ];
}

export const useNav = () => useQuery({ queryKey: ['nav'], queryFn: api.nav });
export const useOverview = () =>
  useQuery({ queryKey: ['overview'], queryFn: api.overview, refetchInterval: every(6000) });
/** What every agent is doing right now: cheap on the hub (local reads), so it's fresh within seconds. */
export const useNowBoard = () => useQuery({ queryKey: ['now'], queryFn: api.now, refetchInterval: every(3000) });
/** A page of the whole activity feed under one filter. */
export const useActivity = (show: ActivityFilter, page: number) =>
  useQuery({
    queryKey: ['activity', show, page],
    queryFn: () => api.activity(show, page),
    refetchInterval: every(6000),
    placeholderData: keepPreviousData,
  });
export const useAgents = () => useQuery({ queryKey: ['agents'], queryFn: api.agents });
export const useAgent = (name: string) =>
  useQuery({ queryKey: ['agent', name], queryFn: () => api.agent(name), refetchInterval: every(6000) });
export const useCompanion = (name: string) =>
  useQuery({
    queryKey: ['companion', name],
    queryFn: () => api.companion(name),
    enabled: !!name,
    refetchInterval: every(5000),
  });
/** Reads what the main pages show before anyone opens them: the agents, and the viewer's own agents and companions. */
export function useReadMain(): () => Promise<void> {
  const client = useQueryClient();
  return useCallback(async () => {
    const { agents } = await client.query({ queryKey: ['agents'], queryFn: api.agents });
    const mine = agents.filter((a) => a.mine);
    await Promise.allSettled([
      ...mine.map((a) => client.query({ queryKey: ['agent', a.name], queryFn: () => api.agent(a.name) })),
      ...mine
        .flatMap((a) => a.companions ?? [])
        .map((c) => client.query({ queryKey: ['companion', c.name], queryFn: () => api.companion(c.name) })),
    ]);
  }, [client]);
}
/** What came in while vacation mode was on and what became of it (its owner's), every 5 s. */
export const useVacation = (name: string, enabled = true) =>
  useQuery({
    queryKey: ['companion', name, 'vacation'],
    queryFn: () => api.companionVacation(name),
    enabled: !!name && enabled,
    refetchInterval: every(5000),
  });
/** The viewer's channels: every 2 s while one is on its way somewhere or a WhatsApp code was `asked` for. */
export function useChannels(asked = false) {
  const fast = every(2000);
  const slow = every(6000);
  return useQuery({
    queryKey: ['channels'],
    queryFn: api.channels,
    refetchInterval: (q) => (asked || changing(q.state.data) ? fast() : slow()),
  });
}
/** The people who matter across your chat apps, and with `find` the others it matches (read again every 10 s). */
export const usePeople = (find = '') =>
  useQuery({
    queryKey: ['people', find],
    queryFn: () => api.people(find),
    placeholderData: keepPreviousData,
    refetchInterval: every(10_000),
  });
export const useDevices = (name: string) => useQuery({ queryKey: ['devices', name], queryFn: () => api.devices(name) });
export const useNudges = (name: string) =>
  useQuery({ queryKey: ['nudges', name], queryFn: () => api.nudges(name), refetchInterval: every(15_000) });
export const usePausedChats = (name: string) =>
  useQuery({ queryKey: ['paused-chats', name], queryFn: () => api.pausedChats(name), refetchInterval: every(15_000) });
export const useWatches = (name: string, on = true) =>
  useQuery({
    queryKey: ['watches', name],
    queryFn: () => api.watches(name),
    enabled: on,
    refetchInterval: every(15_000),
  });
export const useFailedChats = (name: string) =>
  useQuery({ queryKey: ['failed-chats', name], queryFn: () => api.failedChats(name), refetchInterval: every(15_000) });
export const useCompanionCases = (name: string, show: string, limit: number) =>
  useQuery({
    queryKey: ['companion-cases', name, show, limit],
    queryFn: () => api.companionCases(name, show, limit),
    refetchInterval: every(5000),
    placeholderData: keepPreviousData,
  });
export const useCompanionTasks = (name: string, f: TaskQuery) =>
  useQuery({
    queryKey: ['companion-tasks', name, f],
    queryFn: () => api.companionTasks(name, f),
    refetchInterval: every(5000),
    placeholderData: keepPreviousData,
  });
/** Every message the companion sent; its key starts as the companion's, so a change of the companion reads it again. */
export const useCompanionSent = (name: string) =>
  useQuery({
    queryKey: ['companion', name, 'sent'],
    queryFn: () => api.companionSent(name),
    refetchInterval: every(15_000),
  });
/** One task (a case) whole, for its own page. */
export const useCompanionTask = (name: string, id: string) =>
  useQuery({
    queryKey: ['companion-task', name, id],
    queryFn: () => api.companionTask(name, id),
    refetchInterval: every(15_000),
  });
export const useCompanionSecrets = (name: string) =>
  useQuery({ queryKey: ['companion-secrets', name], queryFn: () => api.companionSecrets(name) });
export const useCompanionRouting = (name: string) =>
  useQuery({ queryKey: ['companion-routing', name], queryFn: () => api.companionRouting(name) });

/** The routing dry run for an example (and an unsaved rule in it), asked again once the example has stayed the same
 * for a quarter second. */
export function useRoutingTry(name: string, example: Record<string, unknown>) {
  const shown = JSON.stringify(example);
  const [asked, setAsked] = useState(shown);
  useEffect(() => {
    const t = setTimeout(() => {
      setAsked(shown);
    }, 250);
    return () => {
      clearTimeout(t);
    };
  }, [shown]);
  return useQuery({
    queryKey: ['companion-routing-try', name, asked],
    queryFn: () => api.companionRoutingTry(name, JSON.parse(asked) as Record<string, unknown>),
    placeholderData: keepPreviousData,
    retry: false,
  });
}
export const useCompanionInstructions = (name: string) =>
  useQuery({ queryKey: ['companion-instructions', name], queryFn: () => api.companionInstructions(name) });
/** The QR code or pairing code linking your phone, re-read every 2 s while the card asks for it (`on`). */
export const useCompanionLogs = (name: string) =>
  useQuery({ queryKey: ['companion-logs', name], queryFn: () => api.companionLogs(name), refetchInterval: 5000 });
export const useServices = () => useQuery({ queryKey: ['services'], queryFn: api.services });
export const useConfigs = () => useQuery({ queryKey: ['configs'], queryFn: api.configs });
export const useStorage = () => useQuery({ queryKey: ['storage'], queryFn: api.storage });
/** Quick while a cleanup job waits or runs, so its state drives the page; slow otherwise. */
export const useCleanup = () =>
  useQuery({
    queryKey: ['cleanup'],
    queryFn: api.cleanup,
    refetchInterval: (q) => (q.state.data?.running ? 2000 : 30_000),
  });
/** Quick while a build runs, so the card shows it; slow otherwise. */
export const useT3Desktop = () =>
  useQuery({
    queryKey: ['t3-desktop'],
    queryFn: api.t3Desktop,
    refetchInterval: (q) => (q.state.data?.state === 'building' ? 3000 : 30_000),
  });
const going = (s: JobState) => s === 'active' || s === 'cancelling'; // a cancelling one shows cancelled soon
const running = (d: JobsPage | undefined) => !!d?.jobs.some((j) => going(j.state));
export const useJobs = (enabled = true) =>
  useQuery({
    queryKey: ['jobs'],
    queryFn: api.jobs,
    enabled,
    refetchInterval: (q) => (running(q.state.data) ? 3000 : 15_000),
  });
export const useJob = (ref: { source: string; queue: string; id: string } | null) =>
  useQuery({
    queryKey: ['job', ref?.source, ref?.queue, ref?.id],
    queryFn: () => api.job(ref?.source ?? '', ref?.queue ?? '', ref?.id ?? ''),
    enabled: ref !== null,
    refetchInterval: (q) => (q.state.data && going(q.state.data.job.state) ? 2000 : 15_000),
  });
const working = (m: Manage | undefined) => !!m?.jobs.some((j) => j.state === 'queued' || j.state === 'running');
export const useManage = () =>
  useQuery({
    queryKey: ['manage'],
    queryFn: api.manage,
    refetchInterval: (q) => (working(q.state.data) ? 1500 : 10_000),
  });
export const useJobLog = (id: string | null, live: boolean) =>
  useQuery({
    queryKey: ['job-log', id],
    queryFn: () => api.jobLog(id ?? ''),
    enabled: id !== null,
    refetchInterval: live ? 1000 : false,
  });
export const useSecrets = () => useQuery({ queryKey: ['secrets'], queryFn: api.secrets });
export const useNotifications = () => useQuery({ queryKey: ['notifications'], queryFn: api.notifications });
export const useDisplay = () => useQuery({ queryKey: ['display'], queryFn: api.display });

/** Never refetches, so an open edit isn't overwritten. */
export const useConfigFile = (id: string) =>
  useQuery({ queryKey: ['config', id], queryFn: () => api.config(id), refetchInterval: false });

// A flow's session stays open after it is done; only one not done (a connector's: not finished) is under way.
const signingIn = (p: AccountsPage) =>
  [...p.ai, p.github, ...p.pool.flows].some((f) => f.active && !f.done) || p.connectors.some((c) => c.flow?.active);

export const useAccounts = (name: string) =>
  useQuery({
    queryKey: ['accounts', name],
    queryFn: () => api.accounts(name),
    refetchInterval: (q) => (q.state.data && signingIn(q.state.data) ? 2000 : 15_000),
  });

export const useQaKits = (name: string) =>
  useQuery({
    queryKey: ['qa-kits', name],
    queryFn: () => api.qaKits(name),
    refetchInterval: (q) => (q.state.data?.repos.some((r) => r.run?.state === 'making') ? 5000 : 30_000),
  });

// Revealed secret values are never kept in the cache.
const revealed = { refetchInterval: false, staleTime: 0, gcTime: 0 } as const;

export const useSecretValue = (name: string | null) =>
  useQuery({
    queryKey: ['secret', name],
    queryFn: () => api.secretValue(name ?? ''),
    enabled: name !== null,
    ...revealed,
  });

export const useSecretVersions = (name: string | null) =>
  useQuery({
    queryKey: ['secret-versions', name],
    queryFn: () => api.secretVersions(name ?? ''),
    enabled: name !== null,
  });

export const useEnvValue = (agent: string, key: string, shown: boolean) =>
  useQuery({ queryKey: ['env', agent, key], queryFn: () => api.envValue(agent, key), enabled: shown, ...revealed });

/** Polls a container's log tail each second until one newer than `since` arrives. */
export const useLogsTail = (name: string | null, since: number) =>
  useQuery({
    queryKey: ['logs', name, since],
    queryFn: () => api.logs(name ?? ''),
    enabled: name !== null,
    refetchInterval: (q) => ((q.state.data?.at ?? 0) >= since - 1000 ? false : 1000),
    gcTime: 0,
  });

/** Schedules a nudge cancelled with "Don't continue" again (its Undo); resolves to what the hub said. */
export function useRestoreNudge(agent: string) {
  const qc = useQueryClient();
  return useCallback(
    async (run: string) => {
      const said = await post(`/api/agents/${agent}/nudges/restore`, { run });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['nudges', agent] }),
        qc.invalidateQueries({ queryKey: ['paused-chats', agent] }),
        qc.invalidateQueries({ queryKey: ['now'] }),
      ]);
      return said;
    },
    [agent, qc],
  );
}
/** Toggles presenting; resolves to whether the Display screen is still reachable. */
export function useTogglePresenting() {
  const qc = useQueryClient();
  return useCallback(async () => {
    await post('/api/display/presenting', { toggle: true });
    await qc.invalidateQueries();
    const nav = await qc.query({ queryKey: ['nav'], queryFn: api.nav });
    return nav.display;
  }, [qc]);
}
