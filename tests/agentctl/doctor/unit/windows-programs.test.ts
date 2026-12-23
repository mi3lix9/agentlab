import { expect, test } from 'bun:test';
import { folderFor } from '#agentctl/src/core/util.ts';

test('a Windows program starts in its own folder, since it refuses most Linux ones; others stay where they are', () => {
  expect(folderFor('/mnt/c/Program Files/Tailscale/tailscale.exe')).toEqual({ cwd: '/mnt/c/Program Files/Tailscale' });
  expect(folderFor('/mnt/c/x/powershell.exe', '/mnt/c')).toEqual({ cwd: '/mnt/c' });
  expect(folderFor('tailscale')).toEqual({});
  expect(folderFor('/mnt/pool/bin/tool')).toEqual({});
});
