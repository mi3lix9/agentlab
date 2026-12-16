import { useNavigate } from '@tanstack/react-router';
import { KanbanIcon, SparklesIcon } from 'lucide-react';

import { ThreadDetailsControl } from '~/components/chat/ThreadDetailsControl';

import { routeFromHubPath } from './bridge.logic';
import { useAgentlabThreadLinks } from './runtime';

/** The Docket issue and companion task the hub knows a thread by, each a row that opens its Agentlab page. */
export function AgentlabThreadChip({ threadId }: { threadId: string }) {
  const links = useAgentlabThreadLinks(threadId);
  const navigate = useNavigate();
  if (links.length === 0) return null;
  return (
    <div className="flex flex-col border-t border-border/60 p-1" data-agentlab-thread-links="">
      {links.map((link) => {
        const Icon = link.kind === 'docket' ? KanbanIcon : SparklesIcon;
        return (
          <ThreadDetailsControl
            key={`${link.kind}:${link.path}`}
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2 active:scale-100"
            aria-label={`${link.label}: ${link.title}`}
            onClick={() => {
              const route = routeFromHubPath(link.path);
              void navigate({
                to: '/agentlab/$',
                params: { _splat: route.splat },
                search: route.q === undefined ? {} : { q: route.q },
              });
            }}
          >
            <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="shrink-0 text-muted-foreground">{link.label}</span>
            <span className="min-w-0 flex-1 truncate text-start">{link.title}</span>
          </ThreadDetailsControl>
        );
      })}
    </div>
  );
}
