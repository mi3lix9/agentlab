// What the network checks work out from text: image versions, tunnel logs, names and their levels.
import type { Fact } from './fact.ts';

export function tinyauthFixed(image: string): boolean {
  const m = /:v?(\d+)\.(\d+)\.(\d+)$/.exec(image);
  if (!m) return false;
  const [a, b, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return a > 5 || (a === 5 && (b > 1 || (b === 1 && d >= 3)));
}

export function parseObject(text: string): Record<string, unknown> {
  try {
    const got: unknown = JSON.parse(text);
    return typeof got === 'object' && got !== null && !Array.isArray(got) ? (got as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Whether `name` is a single label below `zone` (Cloudflare's free certificate covers only those).
export function oneLabelBelow(name: string, zone: string): boolean {
  return name.endsWith(`.${zone}`) && !name.slice(0, -zone.length - 1).includes('.');
}

// A tunnel that keeps failing to dial QUIC and never registers since: outbound UDP 7844 is blocked. null: no such failure.
export function tunnelQuic(protocol: string, log: string): Fact | null {
  const lines = log.split('\n');
  const failed = lines.flatMap((l, i) =>
    l.includes('dial a quic connection') || l.includes('edge with quic') ? [i] : [],
  );
  const registered = lines.flatMap((l, i) => (l.includes('Registered tunnel connection') ? [i] : []));
  const lastFailed = failed.at(-1);
  if (lastFailed === undefined) return null;
  const lastRegistered = registered.at(-1);
  const recovered = lastRegistered !== undefined && lastRegistered > lastFailed;
  return [
    'tunnel-quic',
    recovered,
    recovered
      ? `cloudflared (${protocol}) failed to dial QUIC, then registered`
      : `cloudflared (${protocol}) keeps failing to dial QUIC and has not registered since: the tunnel is down`,
    protocol !== 'http2'
      ? 'this network blocks outbound UDP 7844: set [cloudflare] protocol = "http2" in cluster.toml, then agentctl apply'
      : 'agentctl apply (the running tunnel predates protocol = "http2")',
  ];
}
