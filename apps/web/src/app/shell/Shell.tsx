import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Navigate,
  NavigationType,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from 'react-router';
import { useDecisions } from '@/shared/api/actions';
import { useNav, useOverview } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import { HOLD } from '@/shared/utils/decision';
import { awake, inboxRows, unreadCounts } from '@/shared/utils/inbox';
import { useNewVersion, type Offer } from '@/shared/utils/newVersion';
import {
  useNow,
  AgentHues,
  AgentMark,
  AskProvider,
  LivePin,
  say,
  sayError,
  type BarConfig,
  BarButton,
  SkeletonRows,
  useKeyboardUp,
} from '@agentlab/ui';
import { usePresentingSwitch } from '@/features/display';
import { useScheme } from '@agentlab/ui/mode';
import { useEmbedBridge } from './embed';
import { FeedbackBridge } from './feedback';
import { Bars, Edges, EmbedBar, Page, Reconnecting, SideNav, Tabs, Toasts, type MoreItem } from '@agentlab/ui/chrome';
import { BarContext } from '@agentlab/ui/Screen';
import { useLive } from '@/features/overview';
import { ShellContext, type IssuePreset, type PageFoot, type ShellApi } from '@/shared/hooks/shell';
import { useBack, useBackLabel } from '@/shared/hooks/history';
import { LogsProvider } from '@/features/stacks';
import { MACHINE, PLACES, placeOf } from '@/shared/utils/places';

// what the first paint doesn't show loads at idle, so opening it is still instant
const loadPalette = () => import('./Palette').then((m) => ({ default: m.Palette }));
const loadNewIssue = () => import('@/features/docket/screens/NewIssue').then((m) => ({ default: m.NewIssue }));
const Palette = lazy(loadPalette);
const NewIssue = lazy(loadNewIssue);

const NeedsYou = lazy(() => import('@/features/inbox/screens/NeedsYou'));
const Agents = lazy(() => import('@/features/agents/screens/Agents'));
const Agent = lazy(() => import('@/features/agents/screens/Agent'));
const Accounts = lazy(() => import('@/features/sign-ins/screens/Accounts'));
const Models = lazy(() => import('@/features/models/screens/Models'));
const Onboarding = lazy(() => import('@/features/sign-ins/screens/Onboarding'));
const Companions = lazy(() => import('@/features/companions/screens/Companions'));
const Companion = lazy(() => import('@/features/companions/screens/Companion'));
const Channels = lazy(() => import('@/features/channels/screens/Channels'));
const Channel = lazy(() => import('@/features/channels/screens/Channel'));
const ChannelPage = lazy(() => import('@/features/channels/screens/ChannelPage'));
const People = lazy(() => import('@/features/channels/screens/People'));
const Docket = lazy(() => import('@/features/docket/screens/Board'));
const DocketSettings = lazy(() => import('@/features/docket/screens/Settings'));
const System = lazy(() => import('@/features/stacks/screens/System'));
const Activity = lazy(() => import('@/features/overview/screens/Activity'));
const Manage = lazy(() => import('@/features/agents/screens/Manage'));
const Services = lazy(() => import('@/features/stacks/screens/Services'));
const Configs = lazy(() => import('@/features/stacks/screens/Configs'));
const ConfigFile = lazy(() => import('@/features/stacks/screens/Configs').then((m) => ({ default: m.ConfigFile })));
const Storage = lazy(() => import('@/features/storage/screens/Storage'));
const Cleanup = lazy(() => import('@/features/cleanup/screens/Cleanup'));
const Jobs = lazy(() => import('@/features/jobs/screens/Jobs'));
const Secrets = lazy(() => import('@/features/secrets/screens/Secrets'));
const Notifications = lazy(() => import('@/features/push/screens/Notifications'));
const Display = lazy(() => import('@/features/display/screens/Display'));
const Design = lazy(() => import('@/features/design/screens/Design'));
const Missing = lazy(() => import('./Missing'));

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const LOST_MS = 90_000;

/** A new page fades up into place (a WAAPI animation on the compositor: it never holds a tap the way a view transition does). */
function usePageEntry(page: React.RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  const how = useNavigationType();
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (how !== NavigationType.Pop) window.scrollTo(0, 0);
    if (!still())
      page.current?.animate(
        [
          { opacity: 0.5, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 220, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)' },
      );
  }, [pathname, how, page]);
}

/** Moves to `to` with the address's query and hash kept: links from pushes and older bookmarks. */
function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={`${to}${search}${hash}`} />;
}

/** A companion's page under its agent (`/agents/:profile/:name/...`), as pushes and older links address it. */
function CompanionMoved() {
  const { name = '', '*': rest = '' } = useParams();
  return <Moved to={`/companions/${name}${rest ? `/${rest}` : ''}`} />;
}

/** Older bookmarks under `/next/...`: the same pages without the prefix. */
function NextMoved() {
  const { '*': rest = '' } = useParams();
  const [first, companion, app] = rest.split('/');
  if (first === 'channels' && companion && app) return <Moved to={`/companions/${companion}/channels/${app}`} />;
  return <Moved to={`/${rest}`} />;
}

export function Shell() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const navQuery = useNav();
  const nav = navQuery.data;
  const overview = useOverview().data;
  const [scheme, toggleScheme] = useScheme();
  const [bar, setBar] = useState<BarConfig>({ title: '' });
  const largeTitle = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  const [palette, setPalette] = useState(false);
  const [issue, setIssue] = useState<{ open: boolean; preset: IssuePreset }>({ open: false, preset: {} });
  const [ownSheet, setOwnSheet] = useState(false);
  const [picking, setPicking] = useState(false);
  const [foot, setFoot] = useState<PageFoot>('none');
  const keyboard = useKeyboardUp();
  const now = useNow();
  const { live } = useLive();
  const openT3 = useOpenT3();
  const presenting = usePresentingSwitch();

  const decisions = useDecisions(
    useCallback((text, _a, undo) => say(text, { undo, for: HOLD, id: `decision ${_a.d.id}` }), []),
    useCallback((why: string) => sayError(why), []),
  );
  // the nav badge is the inbox's one count: what is unread on Priority
  const waiting = overview?.needs
    ? unreadCounts(awake(inboxRows(overview.needs, decisions.stateOf), overview.snoozed ?? {}, now)).priority
    : (nav?.attention ?? 0);
  const embed = useEmbedBridge(bar.title, waiting);
  const openPalette = useCallback(() => {
    setPalette(true);
  }, []);
  const newIssue = useCallback((preset: IssuePreset = {}) => {
    setIssue({ open: true, preset });
  }, []);
  const feet = useRef(new Map<object, PageFoot>());
  const pageFoot = useCallback((owner: object, claim: PageFoot) => {
    if (claim === 'none') feet.current.delete(owner);
    else feet.current.set(owner, claim);
    setFoot([...feet.current.values()].at(-1) ?? 'none');
  }, []);
  const shell = useMemo<ShellApi>(
    () => ({ openPalette, newIssue, decisions, sheetUp: setOwnSheet, picking: setPicking, pageFoot }),
    [openPalette, newIssue, decisions, pageFoot],
  );
  useNewVersion(
    useCallback<Offer>((text, label, run, id) => say(text, { action: { label, run }, id, for: Infinity }), []),
  );

  usePageEntry(page);
  const goBack = useBack();
  const backLabel = useBackLabel(bar.title, bar.back?.label);
  // mounted from the first open on (they animate closed), fetched once the first page has painted
  const [used, setUsed] = useState({ palette: false, issue: false });
  if ((palette && !used.palette) || (issue.open && !used.issue))
    setUsed({ palette: used.palette || palette, issue: used.issue || issue.open });
  useEffect(() => {
    const fetchRest = () => void Promise.all([loadPalette(), loadNewIssue()]);
    // Safari has no requestIdleCallback: a timer after the first paint does there
    if (typeof requestIdleCallback !== 'function') {
      const timer = setTimeout(fetchRest, 1500);
      return () => {
        clearTimeout(timer);
      };
    }
    const id = requestIdleCallback(fetchRest, { timeout: 3000 });
    return () => {
      cancelIdleCallback(id);
    };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((o) => !o);
      }
    };
    // a phone has no keys: a triple tap on a screen's large title switches presenting
    const tap = (e: MouseEvent) => {
      if (e.detail === 3 && e.target instanceof Element && e.target.closest('#screen-title')) presenting(e);
    };
    window.addEventListener('keydown', key);
    window.addEventListener('click', tap);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('click', tap);
    };
  }, [presenting]);

  const slot = useMemo(() => ({ set: setBar, largeTitle }), []);
  const places = PLACES.map((p) => (p.value === 'needs' ? { ...p, badge: waiting } : p));
  const more: MoreItem[] = [
    ...MACHINE.map((m) => ({ label: m.label, icon: m.icon, onSelect: () => void navigate(m.to) })),
    {
      label: scheme === 'dark' ? 'Light appearance' : 'Dark appearance',
      icon: scheme === 'dark' ? 'sun' : 'moon',
      onSelect: toggleScheme,
    },
  ];
  const compose = () => {
    newIssue();
  };
  // T3's frame has no global "new issue": a page shows the actions it has
  const actions =
    bar.actions ??
    (bar.back || embed ? undefined : <BarButton icon="plus" label="New issue" perf="open-sheet" onClick={compose} />);
  const lost = navQuery.isError || (navQuery.dataUpdatedAt > 0 && now - navQuery.dataUpdatedAt > LOST_MS);
  const away = keyboard || issue.open || palette || ownSheet;
  // Needs you shows every live card itself; elsewhere the first is pinned
  const pinned = !embed && pathname !== '/' ? live[0] : undefined;

  return (
    <ShellContext.Provider value={shell}>
      <AgentHues.Provider value={nav?.colors}>
        <AskProvider>
          <FeedbackBridge>
            <LogsProvider>
              <BarContext.Provider value={slot}>
                {!embed && (
                  <Bars
                    title={bar.title}
                    back={backLabel}
                    onBack={() => {
                      goBack(bar.back?.to ?? '/');
                    }}
                    actions={actions}
                    more={more}
                    largeTitle={largeTitle}
                    width={bar.width}
                  />
                )}
                {!embed && (
                  <SideNav
                    places={places}
                    machine={MACHINE}
                    value={placeOf(pathname)}
                    onSearch={openPalette}
                    onBrand={presenting}
                  />
                )}
                {embed && (
                  <EmbedBar
                    back={backLabel}
                    onBack={() => {
                      goBack(bar.back?.to ?? '/');
                    }}
                    actions={actions}
                    width={bar.width}
                  />
                )}
                <Page pageRef={page} pinned={!!pinned && foot === 'none'} bare={embed} width={bar.width}>
                  <Suspense fallback={<SkeletonRows count={6} />}>
                    <Routes>
                      <Route path="/" element={<NeedsYou />} />
                      <Route path="/agents" element={<Agents />} />
                      <Route path="/agents/:name" element={<Agent />} />
                      <Route path="/agents/:name/accounts" element={<Accounts />} />
                      <Route path="/agents/:name/models" element={<Models />} />
                      <Route path="/agents/:name/onboarding" element={<Onboarding />} />
                      <Route path="/agents/:profile/:name/*" element={<CompanionMoved />} />
                      <Route path="/companions" element={<Companions />} />
                      <Route path="/companions/:name/channels/:app" element={<Channel />} />
                      <Route path="/companions/:name/*" element={<Companion />} />
                      <Route path="/channels" element={<Channels />} />
                      <Route path="/channels/:id" element={<ChannelPage />} />
                      <Route path="/people" element={<People />} />
                      <Route path="/docket" element={<Docket />} />
                      <Route path="/docket/:ref" element={<Docket />} />
                      <Route path="/docket/:key/settings" element={<DocketSettings />} />
                      <Route path="/docket/:key/settings/:page/*" element={<DocketSettings />} />
                      <Route path="/system" element={<System />} />
                      <Route path="/status" element={<Moved to="/system" />} />
                      <Route path="/activity" element={<Activity />} />
                      <Route path="/manage" element={<Manage />} />
                      <Route path="/services" element={<Services />} />
                      <Route path="/config" element={<Configs />} />
                      <Route path="/config/*" element={<ConfigFile />} />
                      <Route path="/storage" element={<Storage />} />
                      <Route path="/cleanup" element={<Cleanup />} />
                      <Route path="/jobs" element={<Jobs />} />
                      <Route path="/secrets" element={<Secrets />} />
                      <Route path="/notifications" element={<Notifications />} />
                      <Route path="/display" element={<Display />} />
                      <Route path="/design" element={<Design />} />
                      <Route path="/next/*" element={<NextMoved />} />
                      <Route path="*" element={<Missing />} />
                    </Routes>
                  </Suspense>
                </Page>
                {!embed && <Edges />}
                {pinned && (
                  <LivePin
                    live={{
                      ...pinned,
                      mark: <AgentMark name={pinned.agent} host={pinned.host} size="small" />,
                      onOpen: pinned.open ? openT3(pinned.open) : undefined,
                    }}
                    more={live.length - 1}
                    away={away || foot !== 'none' || picking}
                  />
                )}
                {!embed && (
                  <Tabs
                    places={places}
                    value={placeOf(pathname)}
                    away={away || foot !== 'none'}
                    onChange={(v) => {
                      const to = PLACES.find((p) => p.value === v)?.to;
                      if (to && to !== pathname) void navigate(to);
                    }}
                    onSearch={openPalette}
                  />
                )}
                <Suspense>
                  {used.palette && (
                    <Palette
                      open={palette}
                      onOpenChange={setPalette}
                      decisions={decisions}
                      onNewIssue={(title) => {
                        newIssue({ title });
                      }}
                    />
                  )}
                  {used.issue && (
                    <NewIssue
                      open={issue.open}
                      preset={issue.preset}
                      onOpenChange={(open) => {
                        setIssue((x) => ({ ...x, open }));
                      }}
                    />
                  )}
                </Suspense>
                {lost && <Reconnecting />}
                <Toasts />
              </BarContext.Provider>
            </LogsProvider>
          </FeedbackBridge>
        </AskProvider>
      </AgentHues.Provider>
    </ShellContext.Provider>
  );
}
