// The host's other safeguards beside earlyoom, written by `apply` (and `update`, through apply): the autoheal timer, which
// restarts a container that stays unhealthy (Docker itself never does) and records each restart for the watcher's
// alerts, the memory reservation that keeps the host's own services (the media server, Docker, Coolify) in RAM while
// the agents' pool is squeezed, compressed RAM swap (zram) for the host, on WSL the cache trim that hands file cache
// back to Windows, and for the disk budget the journal's size cap, BuildKit's GC and the daily trim that lets the disk
// images shrink. What each one is made of is here; units.service.ts writes them. A failure only warns.
import { AGENT_STACK } from '@agentlab/platform/cluster';
import { stallFile } from '@agentlab/core/stall-rules';
import type { Cluster } from '@/core/config.ts';

export const files = {
  script: '/usr/local/sbin/agentlab-autoheal',
  service: '/etc/systemd/system/agentlab-autoheal.service',
  timer: '/etc/systemd/system/agentlab-autoheal.timer',
  reserve: '/etc/systemd/system/system.slice.d/50-agentlab-memory-low.conf',
  watchdog: '/etc/systemd/system.conf.d/50-agentlab-watchdog.conf',
  softdog: '/etc/modules-load.d/agentlab-softdog.conf',
  watchdogDevice: '/dev/watchdog0',
  zramScript: '/usr/local/sbin/agentlab-zram',
  zramService: '/etc/systemd/system/agentlab-zram.service',
  trimScript: '/usr/local/sbin/agentlab-cache-trim',
  trimService: '/etc/systemd/system/agentlab-cache-trim.service',
  trimTimer: '/etc/systemd/system/agentlab-cache-trim.timer',
  trimLog: '/var/log/agentlab-cache-trim.log',
  reclaim: '/sys/fs/cgroup/memory.reclaim',
  journald: '/etc/systemd/journald.conf.d/50-agentlab.conf',
  dockerDaemon: '/etc/docker/daemon.json',
  fstrimScript: '/usr/local/sbin/agentlab-fstrim',
  fstrimService: '/etc/systemd/system/agentlab-fstrim.service',
  fstrimTimer: '/etc/systemd/system/agentlab-fstrim.timer',
  fstrimLog: '/var/log/agentlab-fstrim.log',
  // what an admin made by hand before agentlab owned these; apply replaces them
  handTimer: '/etc/systemd/system/homelab-autoheal.timer',
  handService: '/etc/systemd/system/homelab-autoheal.service',
  handScript: '/usr/local/sbin/homelab-autoheal',
  handReserve: '/etc/systemd/system.control/system.slice.d/50-MemoryLow.conf', // `systemctl set-property`'s
  handZramService: '/etc/systemd/system/homelab-zram.service',
  handZramScript: '/usr/local/sbin/homelab-zram',
  handTrimTimer: '/etc/systemd/system/homelab-cache-trim.timer',
  handTrimService: '/etc/systemd/system/homelab-cache-trim.service',
  handTrimScript: '/usr/local/sbin/homelab-cache-trim',
  handJournald: '/etc/systemd/journald.conf.d/size.conf',
};

export const AUTOHEAL = 'agentlab-autoheal';
export const CHECK_LABEL = 'agentlab.check'; // scripts/check.sh and apps/web/test.sh label their containers with it
export const FAILED_CHECKS = 6; // health checks failed in a row before a restart (several minutes)
export const AGENT_FAILED_CHECKS = 60; // an agent's restart ends its chats: an hour of failed checks, not minutes
export const SYSTEM_RESERVE = '6G'; // system.slice's MemoryLow: the host's services keep this much
// The units that run a short script stay under MemoryMax=128M; past MemoryHigh the kernel reclaims their page cache and
// slows their writes, so a burst of cache is paid back before it reaches the limit and an OOM kill.
export const SCRIPT_MEMORY_HIGH = '96M';

// Where each restart is recorded, one JSON line, for the watcher (apps/backend/src/features/alerts).
export function autohealLog(cfg: Pick<Cluster, 'data'>): string {
  return `${cfg.data}/hub/watch/autoheal.jsonl`;
}

export function script(cfg: Pick<Cluster, 'data'>): string {
  return [
    '#!/bin/bash',
    `# agentlab: restarts a container whose health check failed ${FAILED_CHECKS} times in a row. Written by agentctl apply;`,
    `# run every minute by ${AUTOHEAL}.timer. Each restart goes to the journal and to ${autohealLog(cfg)}.`,
    `# An agent is restarted only after ${AGENT_FAILED_CHECKS} failed checks: its restart ends every chat running in it.`,
    `# While the server stalls (${stallFile(cfg)}, fresh) nothing is restarted: a restart clears no frozen process.`,
    `log=${autohealLog(cfg)}`,
    `stall=${stallFile(cfg)}`,
    'stalling() { grep -q \'"stalled": *true\' "$stall" 2>/dev/null && [ $(( $(date +%s) - $(stat -c %Y "$stall") )) -lt 600 ]; }',
    `# a check's throwaway containers (label ${CHECK_LABEL}) are no deployment: never restarted, never an alert`,
    `for id in $(docker ps --filter health=unhealthy --format '{{.ID}} {{.Label "${CHECK_LABEL}"}}' | awk '$2 == "" {print $1}'); do`,
    '  streak=$(docker inspect -f \'{{.State.Health.FailingStreak}}\' "$id" 2>/dev/null || echo 0)',
    '  name=$(docker inspect -f \'{{.Name}}\' "$id" | tr -d /)',
    `  [ "\${streak:-0}" -ge ${FAILED_CHECKS} ] || continue`,
    '  reason=$(docker inspect -f \'{{range .State.Health.Log}}{{.Output}}{{"\\n"}}{{end}}\' "$id" | grep -v "^$" | tail -1 | tr -d \'"\\\\\' | cut -c1-200)',
    '  if stalling; then',
    '    echo "not restarting $name: unhealthy for $streak checks while the server stalls (last check: $reason)"',
    '    continue',
    '  fi',
    '  project=$(docker inspect -f \'{{index .Config.Labels "com.docker.compose.project"}}\' "$id" 2>/dev/null)',
    '  service=$(docker inspect -f \'{{index .Config.Labels "com.docker.compose.service"}}\' "$id" 2>/dev/null)',
    '  # Coolify names the compose project by its uuid and keeps the stack name in coolify.resourceName',
    '  stack=$(docker inspect -f \'{{index .Config.Labels "coolify.resourceName"}}\' "$id" 2>/dev/null)',
    `  if [[ ("$project" == ${AGENT_STACK}* || "$stack" == ${AGENT_STACK}*) && "$service" == agent && "\${streak:-0}" -lt ${AGENT_FAILED_CHECKS} ]]; then`,
    '    echo "not restarting $name yet: an agent, unhealthy for $streak checks (last check: $reason)"',
    '    continue',
    '  fi',
    '  echo "restarting $name: unhealthy, $streak failed checks in a row (last check: $reason)"',
    '  ok=true',
    '  docker restart -t 30 "$id" >/dev/null || { ok=false; echo "restart of $name failed"; }',
    '  mkdir -p "$(dirname "$log")"',
    '  printf \'{"at":%s,"container":"%s","streak":%s,"ok":%s,"reason":"%s"}\\n\' "$(date +%s)" "$name" "$streak" "$ok" "$reason" >>"$log"',
    'done',
    '',
  ].join('\n');
}

export function service(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: restart containers that stay unhealthy',
    'After=docker.service',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.script}`,
    `MemoryHigh=${SCRIPT_MEMORY_HIGH}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    'RuntimeMaxSec=300', // a docker that hangs under a stalling server must not leave it running for good
    '',
  ].join('\n');
}

export function timer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: check container health every minute',
    '[Timer]',
    'OnBootSec=3min',
    'OnUnitActiveSec=1min',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export function reserve(): string {
  return [
    "# agentlab: the host's services (system.slice: Docker, the media server, Coolify) keep this much memory while the",
    '# agents (agentlab.slice) are squeezed. Written by agentctl apply.',
    '[Slice]',
    `MemoryLow=${SYSTEM_RESERVE}`,
    '',
  ].join('\n');
}

// Compressed RAM swap for the host's own services: a quarter of the RAM, at most 8 GiB. agentlab's units and check
// containers never swap (MemorySwapMax=0, --memory-swap = --memory), and earlyoom still acts at 6% free memory once half
// the swap is used too.
export const ZRAM = 'agentlab-zram';
export const ZRAM_MAX = 8 * 2 ** 30;

export function zramSize(ram: number): string {
  return `${Math.floor(Math.min(ram / 4, ZRAM_MAX) / 2 ** 20)}M`;
}

// The memory WSL's kernel keeps free: a thirty-second of the RAM, at most 512 MiB. Every connection Windows opens into
// WSL needs a free 512 KiB block; with the kernel's own 45 MiB a full file cache leaves none, wsl.exe times out, and the
// Windows watchdog restarts WSL.
export const WSL_FREE_MAX = 512 * 2 ** 20;

// The reserve alone soon splits into small pieces: with these the kernel gives cache back earlier (in steps of 2% of the RAM,
// not 0.1%) and keeps joining free pieces into large blocks in the background.
export const WSL_WATERMARK = 200;
export const WSL_COMPACTION = 90;

export function wslFreeKb(ram: number): number {
  return Math.floor(Math.min(ram / 32, WSL_FREE_MAX) / 1024);
}

export function zramScript(ram: number, wsl: boolean): string {
  return [
    '#!/bin/bash',
    `# agentlab: compressed RAM swap (zram, ${zramSize(ram)}) for the host, used before any disk swap. Written by`,
    `# agentctl apply; run at boot by ${ZRAM}.service. A zram swap already on is left as it is.`,
    'set -e',
    'modprobe zram',
    "if ! grep -q '^/\\(dev/\\)\\?zram' /proc/swaps; then",
    '  # some kernels (WSL) load zram with no devices: add one (it prints its number)',
    '  [ -e /sys/block/zram0 ] && [ "$(cat /sys/block/zram0/disksize)" = 0 ] && n=0 || n=$(cat /sys/class/zram-control/hot_add)',
    "  avail=$(tr -d '[]' </sys/block/zram$n/comp_algorithm)",
    '  for algo in zstd lz4 lzo-rle lzo; do [[ " $avail " == *" $algo "* ]] && break; done',
    `  zramctl /dev/zram$n --algorithm "$algo" --size ${zramSize(ram)}`,
    '  mkswap -L zram /dev/zram$n >/dev/null',
    '  swapon -p 100 /dev/zram$n',
    'fi',
    'sysctl -q vm.swappiness=100 vm.page-cluster=0 # zram is fast: swap idle pages early, one page at a time',
    ...(wsl
      ? [
          `sysctl -q vm.min_free_kbytes=${wslFreeKb(ram)} # Windows' connections into WSL each need a free 512 KiB block`,
          `sysctl -qe vm.watermark_scale_factor=${WSL_WATERMARK} vm.compaction_proactiveness=${WSL_COMPACTION} # and keep some of that size`,
        ]
      : []),
    '',
  ].join('\n');
}

export function zramService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: compressed RAM swap (zram) for the host',
    'After=local-fs.target',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `ExecStart=${files.zramScript}`,
    `MemoryHigh=${SCRIPT_MEMORY_HIGH}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

// WSL only: the Linux file cache counts as the VM's memory on Windows until it is dropped, so every 15 minutes some
// of the cache above 8 GiB goes back to Windows: the least used first, 3 GiB at most, since dropping it all (or squeezing it
// below what is in use) makes every program read itself back from disk, and the agents freeze for seconds. A kernel that
// cannot reclaim by use drops it whole. Each release is one line of its log, which doctor reads.
export const CACHE_TRIM = 'agentlab-cache-trim';
export const CACHE_KEEP_MB = 8192;
const TRIM_STEP_MB = 256;
const TRIM_STEPS = 12;

export function trimScript(): string {
  return [
    '#!/bin/bash',
    `# agentlab: hands file cache above ${CACHE_KEEP_MB} MB back to Windows, the least used first and at most`,
    `# ${TRIM_STEP_MB * TRIM_STEPS} MB a run (all of it on a kernel that cannot). Written by agentctl apply; run every 15`,
    `# minutes by ${CACHE_TRIM}.timer. Each release goes to ${files.trimLog} (the last 1000 are kept).`,
    `log=${files.trimLog}`,
    "cache() { free -m | awk '/^Mem:/ {print $6}'; }",
    'before=$(cache)',
    `[ "$before" -gt ${CACHE_KEEP_MB} ] || exit 0`,
    `reclaim() { { echo "$1 swappiness=0" >${files.reclaim}; } 2>/dev/null; } # file cache only, nothing to swap`,
    'if reclaim 4K; then',
    `  for _ in {1..${TRIM_STEPS}}; do`,
    `    [ "$(cache)" -gt ${CACHE_KEEP_MB} ] && reclaim ${TRIM_STEP_MB}M || break`,
    '  done',
    'else',
    '  sync',
    '  echo 1 >/proc/sys/vm/drop_caches',
    'fi',
    'after=$(cache)',
    'echo "$(date \'+%F %T\') cache $before MB -> $after MB: released $((before - after)) MB" >>"$log"',
    '[ "$(wc -l <"$log")" -le 2000 ] || { tail -n 1000 "$log" >"$log.new" && mv "$log.new" "$log"; }',
    '',
  ].join('\n');
}

export function trimService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    `Description=agentlab: release WSL file cache above ${CACHE_KEEP_MB} MB back to Windows`,
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.trimScript}`,
    `MemoryHigh=${SCRIPT_MEMORY_HIGH}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    '',
  ].join('\n');
}

export function trimTimer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    'Description=agentlab: release WSL file cache every 15 minutes',
    '[Timer]',
    'OnBootSec=10min',
    'OnUnitActiveSec=15min',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

// A Linux or VM host's out-of-band recovery: systemd pets the hardware watchdog (softdog when the machine has none), so
// a hung kernel reboots instead of hanging. WSL has no watchdog device: the Windows freeze watchdog covers it.
export const RUNTIME_WATCHDOG = '30s';
export const REBOOT_WATCHDOG = '10min';

export function watchdogConf(): string {
  return [
    '# agentlab: systemd pets the watchdog; a host hung for longer reboots. Written by agentctl apply.',
    '[Manager]',
    `RuntimeWatchdogSec=${RUNTIME_WATCHDOG}`,
    `RebootWatchdogSec=${REBOOT_WATCHDOG}`,
    '',
  ].join('\n');
}

export const SOFTDOG =
  '# agentlab: a software watchdog for systemd to pet (this machine has no hardware one)\nsoftdog\n';

// The journal counts toward agentlab's disk budget (its logs share): it keeps at most this much.
export const JOURNAL_MAX = '500M';

export function journald(): string {
  return [
    "# agentlab: the journal's size on disk, part of agentlab's disk budget. Written by agentctl apply.",
    '[Journal]',
    `SystemMaxUse=${JOURNAL_MAX}`,
    '',
  ].join('\n');
}

export function maxUse(text: string | undefined): string {
  return /^\s*SystemMaxUse=(\S+)/m.exec(text ?? '')?.[1] ?? '';
}

// A drop-in made by hand that sets only the journal's size: ours replaces it.
export function sizeOnly(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim());
  return lines.filter((l) => l && !l.startsWith('#')).every((l) => l === '[Journal]' || l.startsWith('SystemMaxUse='));
}

// BuildKit's own GC, so the build cache stays at its cap between agentctl's prunes; Docker's size units are binary.
export function keepStorage(bytes: number): string {
  return bytes % 2 ** 30 === 0 ? `${bytes / 2 ** 30}GB` : `${Math.floor(bytes / 2 ** 20)}MB`;
}

// daemon.json with BuildKit's GC on, keeping `keep`, and every other setting as it was; null when it is so already.
// Throws when the file is not JSON.
export function daemonJson(text: string | undefined, keep: string): string | null {
  const got = (text?.trim() ? JSON.parse(text) : {}) as Record<string, unknown>;
  const builder = (got['builder'] ?? {}) as Record<string, unknown>;
  const gc = (builder['gc'] ?? {}) as Record<string, unknown>;
  if (gc['enabled'] === true && gc['defaultKeepStorage'] === keep) return null;
  const next = { ...got, builder: { ...builder, gc: { ...gc, enabled: true, defaultKeepStorage: keep } } };
  return `${JSON.stringify(next, null, 2)}\n`;
}

// Sparse disk images (the agents' pool, people's disks, the host agent's) and WSL's virtual disk only shrink once the
// blocks freed in them are trimmed: every day, from 30 minutes after boot.
export const FSTRIM = 'agentlab-fstrim';

export function fstrimScript(paths: readonly string[]): string {
  return [
    '#!/bin/bash',
    `# agentlab: trims the host's and agentlab's disks, so the disk images and WSL's virtual disk give back what was freed`,
    `# in them. Written by agentctl apply; run daily by ${FSTRIM}.timer. Each run is one line of ${files.fstrimLog}:`,
    '# when, ok or failed, and what each filesystem trimmed (the last 100 runs are kept).',
    `log=${files.fstrimLog}`,
    'status=ok',
    'said=',
    `for m in ${paths.map((p) => `'${p}'`).join(' ')}; do`,
    '  mountpoint -q "$m" || continue',
    '  out=$(fstrim -v "$m" 2>&1) || status=failed',
    '  said="$said; $out"', // fstrim names the path in what it prints, ok or not
    'done',
    'echo "$(date +%s) $status$said" >>"$log"',
    '[ "$(wc -l <"$log")" -le 200 ] || { tail -n 100 "$log" >"$log.new" && mv "$log.new" "$log"; }',
    '[ "$status" = ok ]',
    '',
  ].join('\n');
}

export function fstrimService(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    "Description=agentlab: trim the host's and agentlab's disks so their images shrink",
    '[Service]',
    'Type=oneshot',
    `ExecStart=${files.fstrimScript}`,
    'Slice=agentlab.slice',
    `MemoryHigh=${SCRIPT_MEMORY_HIGH}`,
    'MemoryMax=128M',
    'MemorySwapMax=0',
    'IOSchedulingClass=idle',
    '',
  ].join('\n');
}

export function fstrimTimer(): string {
  return [
    '# agentlab: written by agentctl apply.',
    '[Unit]',
    "Description=agentlab: trim the host's and agentlab's disks every day",
    '[Timer]',
    'OnBootSec=30min',
    'OnUnitActiveSec=1d',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}
