import type { T3Desktop } from '@agentlab/core/hub-system';
import { ago } from '@/shared/utils/format';

export interface BuildLook {
  icon: string;
  tone: 'ok' | 'warn' | 'bad' | 'info' | undefined;
  title: string;
  detail: string;
}

/** The build's row: what is served, or what is happening to it. */
export function buildLook(d: T3Desktop, now: number): BuildLook {
  const wanted = d.wanted ? `T3 ${d.wanted}` : 'T3';
  switch (d.state) {
    case 'building':
      return {
        icon: 'restart',
        tone: 'info',
        title: `Building for ${wanted}`,
        detail: d.since ? `Started ${ago(d.since, now)}` : 'Started just now',
      };
    case 'ready':
      return { icon: 'check', tone: 'ok', title: `Built for T3 ${d.t3}`, detail: ago(d.builtAt, now) };
    case 'failed':
      return {
        icon: 'alert',
        tone: 'bad',
        title: d.t3 ? 'Build failed' : 'Not built yet',
        detail: d.t3 ? `Still serving T3 ${d.t3}` : 'Nothing to serve yet',
      };
    default:
      return {
        icon: 'clock',
        tone: undefined,
        title: 'Not built yet',
        detail: d.wanted ? `Waiting to build for ${wanted}` : 'Waiting for an agent to report its T3 version',
      };
  }
}
