import { createFileRoute } from '@tanstack/react-router';

// AgentlabHost (in the _chat layout) shows this route: its frame outlives it
export const Route = createFileRoute('/_chat/agentlab/$')({
  // the hub's own query string, carried as one value so a reload returns to the same page
  validateSearch: (search: Record<string, unknown>): { q?: string } =>
    typeof search.q === 'string' && search.q !== '' ? { q: search.q } : {},
  component: () => null,
});
