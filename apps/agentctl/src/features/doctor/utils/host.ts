// What the host checks read off text: the kernel, the OS, sizes.
import { GIB, gigabytes } from '@agentlab/core/size-rules';

export function kernel(text: string): [number, number] {
  const m = /^(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

export function atLeast(v: [number, number], w: [number, number]): boolean {
  return v[0] > w[0] || (v[0] === w[0] && v[1] >= w[1]);
}

export function osName(text: string | undefined): [name: string, id: string, version: string] {
  if (text === undefined) return ['unknown', '', ''];
  const info = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) info.set(line.slice(0, at), line.slice(at + 1).trimEnd());
  }
  const unquote = (s: string | undefined): string => (s ?? '').replace(/^"+|"+$/g, '');
  return [unquote(info.get('PRETTY_NAME')), info.get('ID') ?? '', unquote(info.get('VERSION_ID'))];
}

export function osSupported(distro: string, version: string): boolean {
  return (
    (distro === 'ubuntu' && ['22.04', '24.04'].includes(version)) ||
    (distro === 'debian' && ['12', '13'].includes(version))
  );
}

export function size(bytes: number): string {
  return bytes >= GIB ? `${gigabytes(bytes, 1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}
