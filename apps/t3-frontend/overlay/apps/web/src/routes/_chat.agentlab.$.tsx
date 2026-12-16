import { createFileRoute } from '@tanstack/react-router';

import { AgentlabSurface } from '../agentlab/AgentlabSurface';

function AgentlabRoute() {
  const { _splat } = Route.useParams();
  const { q } = Route.useSearch();
  return <AgentlabSurface splat={_splat} q={q} />;
}

export const Route = createFileRoute('/_chat/agentlab/$')({
  // the hub's own query string, carried as one value so a reload returns to the same page
  validateSearch: (search: Record<string, unknown>): { q?: string } =>
    typeof search.q === 'string' && search.q !== '' ? { q: search.q } : {},
  component: AgentlabRoute,
});
