// When a companion's home, paused or feature setting may change (the owner sets them on the hub): its settings as they
// are, the app and the change asked for; '' when allowed, else why not, in the words the hub shows.
import type { ChannelSetting } from './channels.ts';

export type SettingChange =
  { set: 'home' } | { set: 'paused'; paused: boolean } | { set: 'feature'; key: string; value: unknown };

// an app is paused when every attachment of the companion on it is
function pausedApps(settings: readonly ChannelSetting[]): Set<string> {
  const apps = new Set(settings.map((s) => s.app));
  return new Set([...apps].filter((app) => settings.filter((s) => s.app === app).every((s) => s.paused)));
}

export function refusalOf(settings: readonly ChannelSetting[], app: string, change: SettingChange): string {
  if (!settings.some((s) => s.app === app)) return 'It is not on that app.';
  if (change.set === 'feature') return '';
  const paused = pausedApps(settings);
  if (change.set === 'home') return paused.has(app) ? 'Turn it on first: a paused app cannot be home.' : '';
  if (!change.paused) return '';
  if (settings.some((s) => s.app === app && s.home)) return 'That is its home: make another app home first.';
  const others = [...new Set(settings.map((s) => s.app))].filter((a) => a !== app);
  return others.every((a) => paused.has(a)) ? 'That is the last app it is on: it needs one.' : '';
}
