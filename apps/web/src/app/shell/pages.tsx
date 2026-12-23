import { lazy, useState, type ComponentType } from 'react';
import { matchPath } from 'react-router';

type Load = () => Promise<{ default: ComponentType }>;

/** A page of its own chunk. One already loaded opens as it is, without the loading rows a lazy one shows first. */
function pageOf(load: Load) {
  const Later = lazy(load);
  let Loaded: ComponentType | undefined;
  return {
    load: () =>
      load().then((m) => {
        Loaded = m.default;
      }),
    Page: () => {
      const [Shown] = useState(() => Loaded ?? Later);
      return <Shown />;
    },
  };
}

const docketSettings = pageOf(() => import('@/features/docket/screens/Settings'));

/** The pages next to the tabs, by route: each loads at idle, or before the first paint when it is the one opened. */
export const LATER = [
  { path: '/agents/:name/accounts', ...pageOf(() => import('@/features/sign-ins/screens/Accounts')) },
  { path: '/agents/:name/models', ...pageOf(() => import('@/features/models/screens/Models')) },
  { path: '/agents/:name/onboarding', ...pageOf(() => import('@/features/sign-ins/screens/Onboarding')) },
  { path: '/companions/:name/channels/:app', ...pageOf(() => import('@/features/channels/screens/Channel')) },
  { path: '/channels', ...pageOf(() => import('@/features/channels/screens/Channels')) },
  { path: '/channels/:id', ...pageOf(() => import('@/features/channels/screens/ChannelPage')) },
  { path: '/people', ...pageOf(() => import('@/features/channels/screens/People')) },
  { path: '/docket/:key/settings', ...docketSettings },
  { path: '/docket/:key/settings/:page/*', ...docketSettings },
  { path: '/system', ...pageOf(() => import('@/features/stacks/screens/System')) },
  { path: '/activity', ...pageOf(() => import('@/features/overview/screens/Activity')) },
  { path: '/manage', ...pageOf(() => import('@/features/agents/screens/Manage')) },
  { path: '/services', ...pageOf(() => import('@/features/stacks/screens/Services')) },
  { path: '/config', ...pageOf(() => import('@/features/stacks/screens/Configs')) },
  {
    path: '/config/*',
    ...pageOf(() => import('@/features/stacks/screens/Configs').then((m) => ({ default: m.ConfigFile }))),
  },
  { path: '/storage', ...pageOf(() => import('@/features/storage/screens/Storage')) },
  { path: '/cleanup', ...pageOf(() => import('@/features/cleanup/screens/Cleanup')) },
  { path: '/jobs', ...pageOf(() => import('@/features/jobs/screens/Jobs')) },
  { path: '/secrets', ...pageOf(() => import('@/features/secrets/screens/Secrets')) },
  { path: '/notifications', ...pageOf(() => import('@/features/push/screens/Notifications')) },
  { path: '/display', ...pageOf(() => import('@/features/display/screens/Display')) },
  { path: '/design', ...pageOf(() => import('@/features/design/screens/Design')) },
  { path: '*', ...pageOf(() => import('./Missing')) },
];

const OPEN_MS = 150; // a page whose code takes longer opens with its loading rows

/** The code of the page at `path`, loaded before the app draws it. */
export function openPage(path: string): Promise<void> {
  const page = LATER.find((p) => p.path !== '*' && matchPath(p.path, path));
  const late = new Promise<void>((resolve) => {
    setTimeout(resolve, OPEN_MS);
  });
  return page ? Promise.race([page.load().catch(() => undefined), late]) : Promise.resolve();
}
