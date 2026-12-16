import { describe, expect, test } from 'bun:test';
import { launchdPlist, systemdUnit, windowsTask } from '#local/src/features/service/utils/units.ts';

describe('what each service manager is given', () => {
  test('systemd runs the binary in the foreground, restarts it on failure and starts it with the user', () => {
    const unit = systemdUnit(['/home/sara/.local/bin/agentlab-local'], { AGENTLAB_LOCAL_HOME: '/home/sara/50% cfg' });
    expect(unit).toContain('ExecStart="/home/sara/.local/bin/agentlab-local" "--foreground"');
    expect(unit).toContain('Environment="AGENTLAB_LOCAL_HOME=/home/sara/50%% cfg"');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('WantedBy=default.target');
  });

  test('launchd runs it at load, again if it crashes, and logs to the log file', () => {
    const plist = launchdPlist(['/Users/sara/bin/agentlab-local'], {}, '/Users/sara/Library/a&b.log');
    expect(plist).toContain('<string>/Users/sara/bin/agentlab-local</string>\n    <string>--foreground</string>');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>SuccessfulExit</key>\n    <false/>');
    expect(plist).toContain('<string>/Users/sara/Library/a&amp;b.log</string>');
  });

  test('the Windows task runs with no window, at sign-in, with no time limit, and starts now', () => {
    const task = windowsTask([
      String.raw`C:\Users\Sara O'Neil\AppData\Local\Programs\agentlab-local\agentlab-local.exe`,
    ]);
    expect(task).toContain(
      String.raw`-Execute 'conhost.exe' -Argument '--headless "C:\Users\Sara O''Neil\AppData\Local\Programs\agentlab-local\agentlab-local.exe" --foreground'`,
    );
    expect(task).toContain('-AtLogOn');
    expect(task).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)');
    expect(task).toContain("Start-ScheduledTask -TaskName 'agentlab-local'");
  });
});
