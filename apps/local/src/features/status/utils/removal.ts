// What `uninstall` removes besides the setup: this program's own file, when it is one.
import { basename } from 'node:path';

// The binary itself, when it is one (not Bun running the source).
export function binaryOf(command: readonly string[]): string | undefined {
  const [first, script] = command;
  return script || !first || /^bun(\.exe)?$/.test(basename(first)) ? undefined : first;
}

// a running program's file can't be deleted on Windows: a detached shell does it once this one has exited
export const windowsRemoval = (bin: string): string[] => [
  'cmd.exe',
  '/d',
  '/c',
  `ping -n 3 127.0.0.1 >nul & del /f /q "${bin}"`,
];

export const removed = (dir: string, bin: string | undefined): string =>
  `Removed the background service, your setup in ${dir}${bin ? ` and ${bin}` : ''}.`;
