// What each system's service manager is given: the unit, the property list, the scheduled task. Pure text, so the
// tests read exactly what is installed.

export const LABEL = 'dev.agentlab.local';
export const TASK = 'agentlab-local';

const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
// systemd: a word in double quotes, with its backslashes, quotes and specifiers escaped
const word = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
// PowerShell: a single-quoted string
const ps = (s: string) => `'${s.replaceAll("'", "''")}'`;

export function systemdUnit(command: string[], env: Record<string, string>): string {
  return [
    '[Unit]',
    'Description=agentlab-local: this computer, for an agentlab agent',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${[...command, '--foreground'].map(word).join(' ')}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${word(`${k}=${v}`)}`),
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function launchdPlist(command: string[], env: Record<string, string>, log: string): string {
  const strings = (list: string[]) => list.map((s) => `    <string>${xml(s)}</string>`).join('\n');
  const vars = Object.entries(env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([...command, '--foreground'])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

// A task that starts at sign-in and runs with no window and no console: conhost --headless gives the program a console
// nobody sees, and the Task Scheduler (not the PowerShell that set it up) is its parent, so closing that window
// leaves it running. No time limit (the default stops a task after 72 hours), and it restarts if it crashes.
export function windowsTask(command: string[]): string {
  const args = ['--headless', ...command, '--foreground'].map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
  return [
    `$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${ps(args)}`,
    '$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"',
    '$p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType Interactive -RunLevel Limited',
    '$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskName ${ps(TASK)} -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${ps(TASK)}`,
  ].join('; ');
}
