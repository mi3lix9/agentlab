import { BotIcon, InboxIcon, KanbanIcon, ServerIcon, SparklesIcon, type LucideIcon } from 'lucide-react';

import type { AgentlabPlace } from './bridge.logic';

export const PLACE_ICONS: Record<AgentlabPlace['key'], LucideIcon> = {
  needs: InboxIcon,
  docket: KanbanIcon,
  agents: BotIcon,
  companions: SparklesIcon,
  system: ServerIcon,
};
