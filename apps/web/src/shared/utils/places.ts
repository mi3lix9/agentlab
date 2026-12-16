import type { Stack } from '@agentlab/core/hub-parts';
import type { Place } from '@agentlab/ui/chrome';

/** The tabs: what waits on you, the work, and the two kinds of helpers. Search is the bar's last item. */
export const PLACES: Place[] = [
  { value: 'needs', label: 'Needs you', icon: 'inbox', to: '/' },
  { value: 'docket', label: 'Docket', icon: 'board', to: '/docket' },
  { value: 'agents', label: 'Agents', icon: 'bot', to: '/agents', perf: 'tap-target' },
  { value: 'companions', label: 'Companions', icon: 'chat', to: '/companions' },
];

/** The machine's place: under More on a phone, in the sidebar on a desktop. */
export const MACHINE: Place[] = [{ value: 'system', label: 'System', icon: 'server', to: '/system' }];

/** A page of the hub as a path the router opens, '' for anything outside it (a link out). */
export const inHub = (to: string): string => (to.startsWith('/') && !to.startsWith('//') ? to : '');

/** An agent's own container: its stack's agent service, else the stack's first. */
export function agentContainer(stacks: Stack[] | undefined, agent: string): string {
  const stack = stacks?.find(
    (s) => s.role === 'agent' && (s.label === agent || s.profile === agent || s.id.endsWith(agent)),
  );
  return (stack?.containers.find((c) => c.service === 'agent') ?? stack?.containers[0])?.name ?? '';
}

// the machine's pages, by their paths' first part
const SYSTEM_PAGES = new Set([
  'system',
  'status',
  'activity',
  'services',
  'storage',
  'cleanup',
  'secrets',
  'jobs',
  'manage',
  'config',
  'notifications',
  'display',
  'design',
]);

/** The place a path belongs to: channels and an agent's companions sit under Companions, the machine's pages under
 * System. */
export function placeOf(path: string): string {
  const [first = '', , child] = path.split('/').slice(1);
  if (first === '') return 'needs';
  if (first === 'channels' || first === 'people') return 'companions';
  if (first === 'agents' && child && child !== 'accounts' && child !== 'models' && child !== 'onboarding')
    return 'companions';
  if (SYSTEM_PAGES.has(first)) return 'system';
  return first;
}
