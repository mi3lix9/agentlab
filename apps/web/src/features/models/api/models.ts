import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { get, postFor } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import { useFeedback } from '@/shared/hooks/feedback';
import type { ModelSettings, ModelsView } from '@agentlab/core/models';

const key = (agent: string) => ['models', agent];

/** What each model tier runs on for the agent (as T3 reports it) and the owner's model settings. */
export const useModels = (agent: string, on = true) =>
  useQuery({
    queryKey: key(agent),
    queryFn: () => get<ModelsView>(`/api/agents/${agent}/models`),
    enabled: on,
    refetchInterval: every(15_000),
  });

/** Saves the model settings: the page shows them at once, and a refusal puts the last ones back and says why. */
export function useSaveModels(agent: string): (settings: ModelSettings) => Promise<boolean> {
  const qc = useQueryClient();
  const { toast } = useFeedback();
  return useCallback(
    async (settings) => {
      const before = qc.getQueryData<ModelsView>(key(agent));
      if (before) qc.setQueryData<ModelsView>(key(agent), { ...before, settings });
      try {
        qc.setQueryData(key(agent), await postFor<ModelsView>(`/api/agents/${agent}/models`, settings));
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
