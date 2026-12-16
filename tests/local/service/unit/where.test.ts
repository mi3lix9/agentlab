// Where each system's registration lives and which manager runs it.
import { describe, expect, test } from 'bun:test';
import {
  kindOn,
  keptEnv,
  launchdDomain,
  plistFile,
  selfCommandOf,
  unitFile,
} from '#local/src/features/service/utils/where.ts';

describe('the background registration', () => {
  test('uses the system’s own manager, and a process of its own where there is no user systemd', () => {
    expect(kindOn('mac', false)).toBe('launchd');
    expect(kindOn('windows', false)).toBe('task');
    expect(kindOn('linux', true)).toBe('systemd');
    expect(kindOn('linux', false)).toBe('detached');
  });

  test('lives in the user’s own folders', () => {
    expect(unitFile({}, '/home/sara')).toBe('/home/sara/.config/systemd/user/agentlab-local.service');
    expect(unitFile({ XDG_CONFIG_HOME: '/cfg' }, '/home/sara')).toBe('/cfg/systemd/user/agentlab-local.service');
    expect(plistFile('/Users/sara')).toBe('/Users/sara/Library/LaunchAgents/dev.agentlab.local.plist');
    expect(launchdDomain(502)).toBe('gui/502');
  });

  test('keeps a setup folder set by hand, and runs the binary itself or Bun with its script', () => {
    expect(keptEnv({ AGENTLAB_LOCAL_HOME: '/elsewhere' })).toEqual({ AGENTLAB_LOCAL_HOME: '/elsewhere' });
    expect(keptEnv({})).toEqual({});
    expect(selfCommandOf('/src/main.ts', true, '/usr/bin/bun')).toEqual(['/usr/bin/bun', '/src/main.ts']);
    expect(selfCommandOf('/$bunfs/root/agentlab-local', false, '/bin/agentlab-local')).toEqual(['/bin/agentlab-local']);
  });
});
