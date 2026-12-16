import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { get, postFor } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import { useFeedback } from '@/shared/hooks/feedback';
import type { KeepaliveView } from '@agentlab/core/keepalive';

const key = (agent: string) => ['keepalive', agent];

/** Whether the agent keeps its providers' usage windows running, and each provider's last and next ping. */
export const useKeepalive = (agent: string) =>
  useQuery({
    queryKey: key(agent),
    queryFn: () => get<KeepaliveView>(`/api/agents/${agent}/keepalive`),
    refetchInterval: every(15_000),
  });

/** Saves the switch: the page shows it at once, and a refusal puts the last one back and says why. */
export function useSaveKeepalive(agent: string): (enabled: boolean) => Promise<boolean> {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (enabled) => {
      const before = qc.getQueryData<KeepaliveView>(key(agent));
      if (before) qc.setQueryData<KeepaliveView>(key(agent), { ...before, enabled });
      try {
        qc.setQueryData(key(agent), await postFor<KeepaliveView>(`/api/agents/${agent}/keepalive`, { enabled }));
        return true;
      } catch (e) {
        qc.setQueryData(key(agent), before);
        toast((e as Error).message, true);
        return false;
      }
    },
    [agent, qc, toast],
  );
}
