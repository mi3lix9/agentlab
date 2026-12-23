import { scopeThreadRef } from '@t3tools/client-runtime/environment';
import { EnvironmentId, ThreadId } from '@t3tools/contracts';
import { useMatch, useNavigate } from '@tanstack/react-router';
import { PlugZapIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { Button } from '~/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty';
import { SidebarInset } from '~/components/ui/sidebar';
import { Skeleton } from '~/components/ui/skeleton';
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from '~/components/WorkspaceBreadcrumb';
import { WorkspacePageHeader } from '~/components/WorkspacePageHeader';
import { isElectron } from '~/env';
import { useRenderedAppearance } from '~/hooks/useTheme';
import { readLocalApi } from '~/localApi';
import { workspaceAreaProps } from '~/lib/workspaceFocus';
import { useEnvironments, usePrimaryEnvironmentId } from '~/state/environments';
import { subscribeThemeCss } from '~/themeCss';
import { buildThreadRouteParams } from '~/threadRoutes';

import {
  PLACES,
  embedUrl,
  frameWaitMs,
  goMessage,
  hubPathFromRoute,
  parseHubMessage,
  pickEnvironment,
  placeOfPath,
  routeFromHubPath,
  themeMessage,
  type ParentMessage,
} from './bridge.logic';
import { readThemeTokens, watchThemeTokens } from './readTheme';
import { setHubSignal, useAgentlabState } from './runtime';

// How long after "ready" the frame is shown without the hub's word that it painted T3's look (an older hub says none).
const SHOWN_WAIT_MS = 800;

/** T3's loading look while the hub starts: the page's title row and a grouped list, in T3's own skeleton. */
function FrameSkeleton() {
  return (
    <div
      className="absolute inset-0 z-10 overflow-hidden bg-background px-5 pt-6 sm:px-6"
      role="status"
      aria-label="Loading"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-8">
        {[4, 3].map((rows) => (
          <div key={rows} className="space-y-2.5">
            <Skeleton className="ms-3 h-5 w-32 sm:ms-4" />
            <div className="divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60">
              {Array.from({ length: rows }, (_, row) => (
                <div key={row} className="flex items-center gap-3 px-3 py-3 sm:px-4">
                  <Skeleton shape="card" className="size-6 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className="h-3.5 w-2/5" />
                    <Skeleton className="h-3 w-3/5" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Unreachable({ children, retry }: { children: string; retry: (() => void) | null }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-background p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PlugZapIcon />
          </EmptyMedia>
          <EmptyTitle>Agentlab hub not reachable</EmptyTitle>
          <EmptyDescription>{children}</EmptyDescription>
        </EmptyHeader>
        {retry ? (
          <Button variant="outline" size="sm" onClick={retry}>
            Try again
          </Button>
        ) : null}
      </Empty>
    </div>
  );
}

/** The hub's own page, in a frame that fills the content area, kept in step with T3's route, theme and threads. Not
 * `active`, it is hidden and stays loaded: the frame's own moves then never move T3. */
function AgentlabSurface({ splat, q, active }: { splat: string | undefined; q: string | undefined; active: boolean }) {
  const state = useAgentlabState();
  const hub = state.config?.hub;
  // read when a wait starts: a hub the polls reach gets longer to show its page
  const hubAnswers = useRef(state.reachable);
  hubAnswers.current = state.reachable;
  const appearance = useRenderedAppearance();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const frame = useRef<HTMLIFrameElement>(null);
  const hubPath = hubPathFromRoute(splat, q);
  // the path the frame shows: a route change that is not the frame's own is sent to it
  const shown = useRef(hubPath);
  const firstPath = useRef(hubPath);
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  // the frame stays hidden (T3's skeleton over T3's background) until the hub has painted T3's look
  const [revealed, setRevealed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sentTheme = useRef('');
  // the hub's name for the page it showed when it said it: a name never outlives its page
  const [title, setTitle] = useState<{ path: string; text: string } | null>(null);

  const send = (message: ParentMessage) => {
    if (hub) frame.current?.contentWindow?.postMessage(message, hub);
  };

  // T3's look as drawn now, sent when it differs from what the hub was last told (or when the hub asks again)
  const sendTheme = useEffectEvent((force: boolean) => {
    const message = themeMessage(appearance, readThemeTokens());
    const key = JSON.stringify(message);
    if (!force && key === sentTheme.current) return;
    sentTheme.current = key;
    send(message);
  });

  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (!hub || event.source !== frame.current?.contentWindow) return;
    const message = parseHubMessage(event.data, event.origin, hub);
    if (message === null) return;
    switch (message.type) {
      case 'ready':
        setReady(true);
        setSlow(false);
        setHubSignal({ reachable: true });
        sendTheme(true);
        if (active && shown.current !== hubPath) {
          shown.current = hubPath;
          send(goMessage(hubPath));
        }
        break;
      case 'shown':
        setRevealed(true);
        break;
      case 'open-url':
        void readLocalApi()?.shell.openExternal(message.url);
        break;
      case 'navigate': {
        shown.current = message.path;
        if (!active || message.path === hubPath) break;
        const next = routeFromHubPath(message.path);
        void navigate({
          to: '/agentlab/$',
          params: { _splat: next.splat },
          search: next.q === undefined ? {} : { q: next.q },
        });
        break;
      }
      case 'open-thread': {
        const environmentId = pickEnvironment(environments, message, primaryEnvironmentId);
        if (environmentId === null) break;
        const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(message.threadId));
        void navigate({ to: '/$environmentId/$threadId', params: buildThreadRouteParams(ref) });
        break;
      }
      case 'title':
        setTitle({ path: shown.current, text: message.title });
        break;
      case 'badge':
        setHubSignal({ needs: message.count, reachable: true });
        break;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window message listener for the hub's frame
  useEffect(() => {
    const listener = (event: MessageEvent) => onMessage(event);
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, []);

  // the route moved without the frame (sidebar, palette, Back, Forward): the frame follows
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the frame where the route went
  useEffect(() => {
    if (!active || !ready || shown.current === hubPath) return;
    shown.current = hubPath;
    send(goMessage(hubPath));
  }, [active, hubPath, ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows T3's theme into the frame
  useEffect(() => {
    if (ready) sendTheme(false);
  }, [appearance, ready]);

  // a theme change that is not a change of light and dark (a palette, the interface font size, contrast): it shows on
  // <html> or in T3's theme sheet a moment after it is made
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows T3's look into the frame
  useEffect(() => {
    if (!ready) return;
    const stopAttributes = watchThemeTokens(() => sendTheme(false));
    const stopSheet = subscribeThemeCss(() => sendTheme(false));
    return () => {
      stopAttributes();
      stopSheet();
    };
  }, [ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the frame's first word
  useEffect(() => {
    if (!hub) return;
    setReady(false);
    setSlow(false);
    setRevealed(false);
    sentTheme.current = '';
    const timer = setTimeout(() => setSlow(true), frameWaitMs(hubAnswers.current));
    return () => clearTimeout(timer);
  }, [hub, attempt]);

  // a hub that does not say it painted (an older one) is shown a moment after it said it is ready
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the hub's word that it painted
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => setRevealed(true), SHOWN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  const place = PLACES.find((p) => p.key === placeOfPath(hubPath));
  const heading = (title?.path === hubPath ? title.text : undefined) ?? place?.label ?? 'Agentlab';
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the window title follows the page
  useEffect(() => {
    if (!active) return;
    const before = document.title;
    document.title = `${heading} · Agentlab`;
    return () => {
      document.title = before;
    };
  }, [active, heading]);

  const tryAgain = () => {
    firstPath.current = hubPath;
    shown.current = hubPath;
    setAttempt((n) => n + 1);
  };
  const onOpen = useEffectEvent(() => {
    if (slow && !ready) tryAgain();
  });
  // a hub that did not answer while the page was hidden is asked again when it opens
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the page opened
  useEffect(() => {
    if (active) onOpen();
  }, [active]);

  const missing = state.config === null;
  return (
    <SidebarInset
      {...(active ? workspaceAreaProps('agentlab', 1) : {})}
      className={active ? 'h-dvh min-h-0 overflow-hidden overscroll-y-none' : 'hidden'}
      aria-hidden={!active}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel="Agentlab breadcrumb" className="flex-1">
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>Agentlab</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{heading}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="relative flex min-h-0 flex-1">
          {hub ? (
            <iframe
              key={attempt}
              ref={frame}
              title="Agentlab"
              src={embedUrl(hub, firstPath.current)}
              className={`size-full border-0 bg-background transition-opacity duration-150 ${revealed ? 'opacity-100' : 'opacity-0'}`}
              allow="clipboard-read; clipboard-write"
            />
          ) : null}
          {hub && !revealed ? <FrameSkeleton /> : null}
          {missing ? (
            <Unreachable retry={null}>
              This T3 frontend was not given an Agentlab hub (/agentlab.json is missing).
            </Unreachable>
          ) : state.config === undefined ? (
            <div
              className="absolute inset-0 z-10 flex items-center justify-center bg-background text-sm text-muted-foreground"
              role="status"
            >
              Connecting to Agentlab…
            </div>
          ) : slow && !ready ? (
            <Unreachable retry={tryAgain}>
              The hub did not answer. Check that it is running and that this device can reach it.
            </Unreachable>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}

// How long after T3 starts the hub's page loads behind it, so T3's own start has the network to itself.
const WARM_AFTER_MS = 3000;

/** The hub's page beside T3's chats: loaded once T3 has started, and kept, so opening Agentlab shows it at once. */
export function AgentlabHost() {
  const match = useMatch({ from: '/_chat/agentlab/$', shouldThrow: false });
  const splat = match?.params._splat;
  const q = match?.search.q;
  const active = match !== undefined;
  const [last, setLast] = useState({ splat, q });
  if (active && (last.splat !== splat || last.q !== q)) setLast({ splat, q });
  const [warm, setWarm] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for T3's own start
  useEffect(() => {
    const timer = setTimeout(() => setWarm(true), WARM_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  // once opened it stays, even when that was before the wait was over
  if (active && !warm) setWarm(true);
  return active || warm ? <AgentlabSurface {...last} active={active} /> : null;
}
