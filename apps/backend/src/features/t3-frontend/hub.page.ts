// The "Use in T3 desktop" card: what the host says of the frontend it serves, and a build now (an admin's).
import type { T3Desktop } from '@agentlab/core/hub-system';
import type { View } from '@/features/display/index.ts';

const OFF: T3Desktop = {
  state: 'off',
  url: '',
  note: '',
  fingerprint: '',
  wanted: '',
  t3: '',
  release: '',
  builtAt: null,
  since: null,
  error: '',
  canRebuild: false,
};

// The host not answering shows no card: there is nothing to say about a build it cannot see.
export async function t3Desktop(v: View): Promise<T3Desktop> {
  try {
    const status = await v.services.host.api.t3Frontend({});
    return { ...status, canRebuild: v.ctx.viewer.admin };
  } catch {
    return OFF;
  }
}

export async function t3Rebuild(v: View): Promise<string> {
  const { host } = v.services;
  await host.call(() => host.api.t3FrontendBuild({}));
  return 'Building; the card shows it.';
}
