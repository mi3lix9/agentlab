// The host's way to change a companion's settings (an agent's request): the companion's own API, as the hub calls it, on
// the address its container has on its networks. A companion that is not running refuses it, so nothing is written
// behind its back.
import { CallError, client } from '@agentlab/core';
import { COMPANION_PORT, HUB_KEY_FILE, hubCompanion, type SettingsPatch } from '@agentlab/core/hub-companion';
import { join } from 'node:path';
import { fileText } from '@/core/files.ts';
import type { Host } from '@/core/host-context.ts';

// How the host reaches a companion: its base URL ('' while it isn't running).
export interface CompanionReach {
  base(host: Host, name: string): Promise<string>;
  fetch?: typeof fetch;
}

// The companion's container is the one with the network alias `companion-<name>` (as the hub reaches it by); its address
// is any of its networks'.
export const dockerCompanionReach: CompanionReach = {
  async base(host, name) {
    const ps = await host.run(['docker', 'ps', '-q']);
    const ids = ps.code === 0 ? ps.out.split(/\s+/).filter(Boolean) : [];
    if (!ids.length) return '';
    const alias = `companion-${name}`;
    const found = await host.run([
      'docker',
      'inspect',
      '-f',
      `{{range $n, $c := .NetworkSettings.Networks}}{{range $c.Aliases}}{{if eq . "${alias}"}}{{$c.IPAddress}} {{end}}{{end}}{{end}}`,
      ...ids,
    ]);
    const address = found.code === 0 ? found.out.split(/\s+/).find(Boolean) : undefined;
    return address ? `http://${address}:${COMPANION_PORT}` : '';
  },
};

export type SettingsCall = (host: Host, name: string, change: SettingsPatch) => Promise<number>;

function keyOf(host: Host, name: string): string {
  try {
    return fileText(join(host.paths.secrets, 'companions', name, HUB_KEY_FILE)).trim();
  } catch {
    return '';
  }
}

export const NOT_RUNNING = 'is not running right now; try again in a minute';

// The change sent through the companion's API: -> the new version; throws the companion's refusal, or that it is not up.
export function settingsCall(reach: CompanionReach = dockerCompanionReach): SettingsCall {
  return async (host, name, change) => {
    const base = await reach.base(host, name);
    const key = keyOf(host, name);
    if (!base || !key) throw new Error(`${name} ${NOT_RUNNING}`);
    try {
      const api = client(hubCompanion, {
        base,
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 5_000, // answered at intake, which other agents' requests wait on
        ...(reach.fetch ? { fetch: reach.fetch } : {}),
      });
      return (await api.settings(change)).version;
    } catch (error) {
      if (error instanceof CallError && error.status >= 400 && error.status < 500) throw error;
      throw new Error(`${name} ${NOT_RUNNING}`, { cause: error });
    }
  };
}
