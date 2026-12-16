// earlyoom on the host: it kills the largest runaway (a test suite, a browser, an agent's build) while the host can
// still act, before the kernel's OOM killer comes too late and a WSL host freezes whole. Installed, configured and
// enabled by `install`, `apply` and `update` (through apply), like the base packages; the Effects are in
// earlyoom.service.ts.

export const files = { config: '/etc/default/earlyoom' };

// What it may kill first (our tools and agents' work) and what it must never (the host's services and the data stores).
const PREFER = ['bun', 'node', 'vitest', 'chromium', 'chrome', 'playwright', 'claude', 'tsc', 'esbuild', 'cc1plus'];
const AVOID = [
  'systemd',
  'init',
  'dockerd',
  'containerd',
  'containerd-shim.*',
  'jellyfin',
  'postgres',
  'coolify',
  'sshd',
  'tailscaled',
  'valkey-server',
  'redis-server',
];

const names = (list: readonly string[]): string => `(^|/)(${list.join('|')})$`;

export function render(): string {
  return [
    '# Kill the largest runaway before WSL freezes: act at 6% free RAM (and 50% free swap). Written by agentctl.',
    `EARLYOOM_ARGS="-m 6 -s 50 -r 3600 --prefer '${names(PREFER)}' --avoid '${names(AVOID)}'"`,
    '',
  ].join('\n');
}
