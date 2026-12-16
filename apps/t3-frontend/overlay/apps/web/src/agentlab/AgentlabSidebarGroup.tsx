import { useLocation, useNavigate } from '@tanstack/react-router';
import { ChevronRightIcon } from 'lucide-react';
import { memo, useState } from 'react';

import { cn } from '~/lib/utils';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from '~/components/ui/sidebar';

import { PLACES, placeOfPath, routeFromHubPath, type AgentlabPlace } from './bridge.logic';
import { PLACE_ICONS } from './placeIcons';
import { useAgentlabState } from './runtime';

const NO_CONFIG = "The frontend server's /agentlab.json could not be read";
const OPEN_KEY = 'agentlab.sidebar.open';

function Count({ count, className }: { count: number | null; className?: string }) {
  if (!count) return null;
  return (
    <span
      aria-label={`${count} waiting`}
      className={cn(
        'ml-auto min-w-4 shrink-0 rounded-full bg-primary px-1 text-center text-[10px] leading-4 font-medium text-primary-foreground tabular-nums',
        className,
      )}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}

/** The Agentlab pages in T3's sidebar: Needs you (with its count), Docket, Agents, Companions and System. */
export const AgentlabSidebarGroup = memo(function AgentlabSidebarGroup() {
  const state = useAgentlabState();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [open, setOpen] = useState(readOpen);
  const current = useLocation({
    select: (location) =>
      location.pathname === '/agentlab' || location.pathname.startsWith('/agentlab/')
        ? placeOfPath(location.pathname.slice('/agentlab'.length) || '/')
        : null,
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {}
  };
  const go = (place: AgentlabPlace) => {
    if (isMobile) setOpenMobile(false);
    const route = routeFromHubPath(place.path);
    void navigate({ to: '/agentlab/$', params: { _splat: route.splat }, search: {} });
  };
  if (state.config === undefined) return null;

  return (
    <div className="flex flex-col gap-0.5" data-agentlab-sidebar="">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex h-7 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRightIcon className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
        <span>Agentlab</span>
        {open ? null : <Count count={state.needs} />}
      </button>
      {open ? (
        state.config === null ? (
          <p className="px-2 pb-1 text-xs text-muted-foreground" role="status" title={state.error ?? NO_CONFIG}>
            Agentlab hub not reachable
          </p>
        ) : (
          <>
            <SidebarMenu>
              {PLACES.map((place) => {
                const Icon = PLACE_ICONS[place.key];
                return (
                  <SidebarMenuItem key={place.key}>
                    <SidebarMenuButton isActive={current === place.key} onClick={() => go(place)}>
                      <Icon />
                      <span>{place.label}</span>
                      {place.key === 'needs' ? <Count count={state.needs} /> : null}
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
            {state.reachable === false ? (
              <p className="px-2 pb-1 text-xs text-muted-foreground" role="status" title={state.error ?? undefined}>
                Agentlab hub not reachable
              </p>
            ) : null}
          </>
        )
      ) : null}
    </div>
  );
});
