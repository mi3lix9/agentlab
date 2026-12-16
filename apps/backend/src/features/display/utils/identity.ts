// The identity headers of a request, as the edge set them (it strips any a client sent).
import { headerOf } from '@agentlab/platform/auth';

const IDENTITY = ['x-agentlab-user', 'x-agentlab-admin', 'x-agentlab-agent', 'x-agentlab-proof'] as const;

export function identityOf(headers: Parameters<typeof headerOf>[0]): Record<string, string> {
  const header = headerOf(headers);
  const out: Record<string, string> = {};
  for (const name of IDENTITY) {
    const value = header(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}
