// On WSL: agentlab's two Windows tasks ([cluster] wsl_autostart, [wsl]). agentlab-boot attaches the disks, starts the
// distro and keeps it up; agentlab-watchdog shuts a frozen WSL down so the boot task brings it back. Their scripts are
// generated from host/wsl into WINDOWS_DATA; apply registers both and retires the hand-made tasks they replace. What the
// scripts, the PowerShell and the tasks are made of is here; wslhost.service.ts runs them.
import type { Cluster } from '@/core/config.ts';
import { machine, stateOf } from '@/core/utils/machine.ts';
import { gib } from '@/features/storage/index.ts';
import { sizeBytes } from '@/core/util.ts';

export const WSL_VERIFIED = 'wsl-tasks';

export const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
// agentlab's folder on Windows: on the system drive, so it is there the moment Windows boots
export const WINDOWS_DATA = 'C:\\ProgramData\\agentlab';
export const DATA = '/mnt/c/ProgramData/agentlab'; // the same folder from WSL
// One JSON line per watchdog firing ({at, kind: 'watchdog', action, reason}); the host alerts once per line.
export const WATCHDOG_EVENTS = `${DATA}/watchdog.jsonl`;
export const WATCHDOG_STATE = `${DATA}/watchdog.state`; // "<state> <misses>"
export const WATCHDOG_LAST = `${DATA}/watchdog.last`; // "<UTC time> <what its last run saw>"
export const BOOT_UP = `${DATA}/boot.up`; // when the boot task's keepalive last started; gone while WSL is down
// Windows paths (linuxPath from WSL). compact.request: "<UTC time> <why>", the boot task compacts at compact_time;
// compact.last: its last compaction, one JSON line (Compaction).
export const COMPACT_REQUEST = `${WINDOWS_DATA}\\compact.request`;
export const COMPACT_LAST = `${WINDOWS_DATA}\\compact.last`;
export const DISK_ROOM = 10 * 2 ** 30; // a smaller cap must leave this much free beside what the disk holds
export const TASK_PATH = '\\agentlab\\';
export const BOOT_TASK = 'agentlab-boot';
export const WATCHDOG_TASK = 'agentlab-watchdog';
export const RETIRED_AUTOSTART = 'Autostart'; // agentlab's earlier task in \agentlab\, which agentlab-boot replaces
export const WATCHDOG_EVERY_MIN = 2;
export const WATCHDOG_LIMIT = 3; // missed probes in a row before a restart
export const MNT = '/mnt'; // where WSL mounts the Windows drives
const TRIGGERS: Record<string, string> = {
  MSFT_TaskBootTrigger: 'boot',
  MSFT_TaskLogonTrigger: 'sign-in',
  MSFT_TaskTimeTrigger: 'schedule',
};

// The watchdog's states, as watchdog.ps1 names them (it is PowerShell, so this is its written-down machine).
export const WATCHDOG = machine('WSL watchdog', {
  ok: ['missing'],
  missing: ['ok', 'restarting'], // missing(n) -> missing(n + 1) keeps the state and counts
  restarting: ['recovered', 'missing'], // missing: it froze again before it answered once
  recovered: ['ok', 'missing'],
});
export type WatchdogState = (typeof WATCHDOG.states)[number];
export const WATCHDOG_ACTIONS = ['restart', 'recovered', 'boot-task-started'] as const;
export type WatchdogAction = (typeof WATCHDOG_ACTIONS)[number];

export interface WatchdogEvent {
  at: string; // ISO time, UTC
  kind: 'watchdog';
  action: WatchdogAction;
  reason: string;
}

export interface Task {
  path: string;
  name: string;
  state: string; // Windows' own: Ready, Running, Disabled...
  trigger: string; // 'boot', 'sign-in', 'schedule', or Windows' trigger class name
  execute: string;
  arguments: string;
  last_run: string; // ISO time, '' never
  last_result: number;
}

// What boot.ps1 writes to compact.last.
export interface Compaction {
  at: string; // ISO time, UTC
  ok: boolean;
  why: string; // 'weekly' or 'asked: <the request>'
  before: number; // the disk file's bytes on Windows
  after: number;
  detail: string;
}

export interface Script {
  name: string;
  path: string; // from WSL
  windows: string;
  text: string;
}

// A PowerShell single-quoted string.
export function quote(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

function list(items: string[]): string {
  return `@(${items.map(quote).join(', ')})`;
}

// C:\x\y -> /mnt/c/x/y
export function linuxPath(windows: string, mnt: string = MNT): string {
  const m = /^([A-Za-z]):\\(.*)$/.exec(windows);
  if (!m) return '';
  return `${mnt}/${(m[1] ?? '').toLowerCase()}/${(m[2] ?? '').replaceAll('\\', '/')}`;
}

// The cap the boot task sets on the distro's whole disk: the [storage] budget plus [wsl] disk_headroom (the OS, the
// host's own Docker), in whole MiB (what wsl --resize takes). 0 leaves it as it is, with why: a cap below what the
// disk holds plus DISK_ROOM is never asked for.
export function diskCapOf(cfg: Cluster, disk: { size: number; used: number } | null): { bytes: number; held: string } {
  const bytes = sizeBytes(cfg.storage.budget) + sizeBytes(cfg.wsl.disk_headroom);
  const want = Math.floor(bytes / 2 ** 20) * 2 ** 20;
  if (disk && want < disk.size && want < disk.used + DISK_ROOM) {
    return {
      bytes: 0,
      held:
        `not shrinking the WSL disk to ${gib(want)} ([storage] budget + [wsl] disk_headroom): it holds ` +
        `${gib(disk.used)} and needs ${gib(DISK_ROOM)} free beside it. Free space (sudo agentctl storage clean) or ` +
        'raise [wsl] disk_headroom',
    };
  }
  return { bytes: want, held: '' };
}

// The two scripts, as agentctl writes them: the settings from cluster.toml, then the template (`template` reads one).
export function scriptsOf(
  cfg: Cluster,
  name: string,
  diskBytes: number,
  template: (file: string) => string,
  mnt: string = MNT,
): Script[] {
  const head = (file: string): string =>
    `# Written by agentctl apply from cluster.toml and agentlab's host/wsl/${file}: changes here are replaced.\n` +
    `$Distro = ${quote(name)}\n$Dir = ${quote(WINDOWS_DATA)}\n`;
  const boot =
    `$Vhds = ${list(cfg.wsl.vhds)}\n$Mounts = ${list(cfg.wsl.mounts)}\n` +
    `$DiskSize = ${String(diskBytes)}\n$DiskFixed = ${cfg.wsl.disk_type === 'fixed' ? '$true' : '$false'}\n` +
    `$CompactAt = ${quote(cfg.wsl.compact_time)}\n`;
  const watchdog = `$TaskPath = ${quote(TASK_PATH)}\n$BootTask = ${quote(BOOT_TASK)}\n$Limit = ${String(WATCHDOG_LIMIT)}\n`;
  const make = (file: string, settings: string): Script => ({
    name: file,
    path: linuxPath(`${WINDOWS_DATA}\\${file}`, mnt),
    windows: `${WINDOWS_DATA}\\${file}`,
    text: head(file) + settings + template(file),
  });
  const out = [make('boot.ps1', boot)];
  if (cfg.wsl.watchdog) out.push(make('watchdog.ps1', watchdog));
  return out;
}

// What a task runs: Windows PowerShell on its script.
export function taskArguments(script: Script): string {
  return `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script.windows}"`;
}

export function splitTask(full: string): [string, string] {
  const i = full.lastIndexOf('\\');
  return [full.slice(0, i + 1), full.slice(i + 1)];
}

// The PowerShell that lists the tasks that exist of these ('\Folder\Name'), and whether this session is admin.
export function tasksCommand(names: string[]): string {
  const wanted = names.map((n) => {
    const [path, name] = splitTask(n);
    return `@(${quote(path)}, ${quote(name)})`;
  });
  return (
    '$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(' +
    '[Security.Principal.WindowsBuiltInRole]::Administrator); ' +
    `$found = @(foreach ($w in @(${wanted.join(', ')})) { ` +
    '$t = Get-ScheduledTask -TaskPath $w[0] -TaskName $w[1] -ErrorAction SilentlyContinue; if (-not $t) { continue }; ' +
    '$i = $t | Get-ScheduledTaskInfo; ' +
    '$last = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToUniversalTime().ToString("o") } else { "" }; ' +
    '[pscustomobject]@{ path = $t.TaskPath; name = $t.TaskName; state = [string]$t.State; ' +
    'trigger = [string]$t.Triggers[0].CimClass.CimClassName; execute = [string]$t.Actions[0].Execute; ' +
    'arguments = [string]$t.Actions[0].Arguments; last_run = $last; last_result = [int64]$i.LastTaskResult } }); ' +
    'ConvertTo-Json -Compress -Depth 3 -InputObject ([pscustomobject]@{ admin = $admin; tasks = $found })'
  );
}

// The tasks and admin flag `tasksCommand` printed ([exit code, output] of the command).
export function parseTasks(rc: number, out: string): { admin: boolean; tasks: Task[] } {
  const line = out.split('\n').find((l) => l.trim().startsWith('{')) ?? '';
  if (rc !== 0 || !line) return { admin: false, tasks: [] };
  const got = JSON.parse(line) as { admin: boolean; tasks: Task[] | Task | null };
  const found = Array.isArray(got.tasks) ? got.tasks : got.tasks ? [got.tasks] : [];
  return { admin: got.admin, tasks: found.map((t) => ({ ...t, trigger: TRIGGERS[t.trigger] ?? t.trigger })) };
}

export const full = (name: string): string => `${TASK_PATH}${name}`;

export function same(t: Task | undefined, script: Script, trigger: string): boolean {
  return t?.execute === 'powershell.exe' && t.arguments === taskArguments(script) && t.trigger === trigger;
}

// The script a hand-made task runs (its -File), as a Windows path.
export function taskScript(t: Task): string {
  return /-File\s+"?([A-Za-z]:\\[^"]+?)"?(\s+-|$)/i.exec(t.arguments)?.[1] ?? '';
}

// PowerShell that registers one task, as admin at boot (S4U, highest) or else at this person's sign-in; -> its 'how'.
export function registerCommand(name: string, script: Script, boot: boolean): string {
  const task = `-TaskPath ${quote(TASK_PATH)} -TaskName ${quote(name)}`;
  const every = `(New-TimeSpan -Minutes ${String(WATCHDOG_EVERY_MIN)})`;
  const atBoot = boot
    ? '(New-ScheduledTaskTrigger -AtStartup)'
    : `(New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval ${every})`;
  const atSignIn = boot ? '(New-ScheduledTaskTrigger -AtLogOn -User $me)' : atBoot;
  const settings = boot
    ? '-ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)'
    : '-ExecutionTimeLimit (New-TimeSpan -Minutes 10) -StartWhenAvailable';
  return (
    `$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${quote(taskArguments(script))}; ` +
    `$s = New-ScheduledTaskSettingsSet ${settings} -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ` +
    '-MultipleInstances IgnoreNew; ' +
    'if ($admin) { ' +
    '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Highest; ' +
    `Register-ScheduledTask ${task} -Action $a -Trigger ${atBoot} -Principal $p -Settings $s -Force ` +
    `-ErrorAction Stop | Out-Null; 'registered ${name} boot' ` +
    '} else { ' +
    '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive; ' +
    `Register-ScheduledTask ${task} -Action $a -Trigger ${atSignIn} -Principal $p -Settings $s -Force ` +
    `-ErrorAction Stop | Out-Null; 'registered ${name} sign-in' }; `
  );
}

export function removeCommand(full: string, stop: boolean): string {
  const [path, name] = splitTask(full);
  const task = `-TaskPath ${quote(path)} -TaskName ${quote(name)}`;
  return (
    `if (Get-ScheduledTask ${task} -ErrorAction SilentlyContinue) { ` +
    `Disable-ScheduledTask ${task} -ErrorAction Stop | Out-Null; ` +
    (stop ? `Stop-ScheduledTask ${task} -ErrorAction SilentlyContinue; ` : '') +
    `Unregister-ScheduledTask ${task} -Confirm:$false -ErrorAction Stop; ${quote(`removed ${full}`)} }; `
  );
}

// How to bring out-of-date scripts up to date without admin rights now.
export const STALE_FIX =
  'restart WSL so the elevated agentlab-boot task starts it (wsl --shutdown from Windows), then run agentctl apply ' +
  'again; or run `sudo agentctl apply` from a WSL terminal opened as administrator';

// The watchdog's saved state, checked against its machine (an unknown one throws).
export function watchdogState(text: string | undefined): { state: WatchdogState; misses: number } {
  const [state = 'ok', misses = '0'] = (text ?? '').trim().split(/\s+/).filter(Boolean);
  return { state: stateOf(WATCHDOG, state), misses: Number(misses) || 0 };
}

// The firings in watchdog.jsonl, oldest first; a line that isn't one is skipped.
export function watchdogEvents(text: string | undefined): WatchdogEvent[] {
  const out: WatchdogEvent[] = [];
  for (const line of (text ?? '').split('\n')) {
    try {
      const e = JSON.parse(line) as Partial<WatchdogEvent>;
      const action = (WATCHDOG_ACTIONS as readonly string[]).includes(String(e.action));
      if (e.kind === 'watchdog' && action && typeof e.at === 'string' && typeof e.reason === 'string') {
        out.push(e as WatchdogEvent);
      }
    } catch {
      // a half-written last line, or a blank one
    }
  }
  return out;
}

// The boot task's last compaction, or null when it has none (or the line isn't one).
export function lastCompaction(text: string | undefined): Compaction | null {
  try {
    const c = JSON.parse(text ?? '') as Partial<Compaction>;
    if (typeof c.at !== 'string' || typeof c.ok !== 'boolean') return null;
    return {
      at: c.at,
      ok: c.ok,
      why: String(c.why ?? ''),
      before: Number(c.before) || 0,
      after: Number(c.after) || 0,
      detail: String(c.detail ?? ''),
    };
  } catch {
    return null;
  }
}
