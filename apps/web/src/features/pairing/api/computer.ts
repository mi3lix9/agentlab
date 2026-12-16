import { useQuery } from '@tanstack/react-query';
import { get } from '@/shared/api/client';
import { every } from '@/shared/api/live';
import type { ComputerPage } from '@agentlab/core/hub-computer';

/** The agent's computer: its pairing code while the command waits to be run, its connector once it has. Looked at often
 * while the sheet is open and waiting, so it flips to Connected as soon as the computer reports. */
export const useComputer = (agent: string, on: boolean) =>
  useQuery({
    queryKey: ['computer', agent],
    queryFn: () => get<ComputerPage>(`/api/agents/${agent}/computer`),
    enabled: on,
    refetchInterval: (q) => (q.state.data?.pairing ? 2000 : every(10_000)()),
  });
