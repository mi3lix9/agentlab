import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { PairRequest, ReportRequest } from '#packages/core/src/local.ts';
import {
  connectorName,
  COMPUTER_ID,
  installCommand,
  LOCAL_TAG,
  LOCAL_VERSION,
  mcpPath,
  PAIRING_CODE,
  QUICK_TUNNEL,
  RELAY_PATH,
} from '#packages/core/src/local-rules.ts';

const TOKEN = 'ab'.repeat(32);

describe('agentlab-local’s shared words', () => {
  test('the install command carries the hub, agent and code, with no character a shell expands', () => {
    const a = { hub: 'https://relay.example.com', agent: 'sara', code: 'ABCD-2345' };
    expect(installCommand('linux', a)).toBe(
      'curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.sh | sh -s -- --hub https://relay.example.com --agent sara --code ABCD-2345',
    );
    expect(installCommand('windows', a)).toBe(
      '& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/local-v0.2.0/apps/local/install.ps1))) `\n  -Hub https://relay.example.com `\n  -Agent sara `\n  -Code ABCD-2345',
    );
    expect(installCommand('mac', { ...a, agent: "a'; rm -rf ~", code: 'X$(id)' })).toEndWith(
      '--agent arm-rf --code Xid',
    );
  });

  test('the relay serves exactly the pair, report, forget and mcp paths', () => {
    for (const ok of [
      '/local/pair',
      mcpPath('0123456789abcdef'),
      '/local/0123456789abcdef/report',
      '/local/0123456789abcdef/forget',
    ]) {
      expect(RELAY_PATH.test(ok)).toBe(true);
    }
    for (const no of [
      '/',
      '/api/agents',
      '/local/',
      '/local/pair/',
      '/local/0123456789abcdef',
      '/local/0123456789ABCDEF/mcp',
      '/local/pair/../x',
      '/local/0123456789abcdef/mcp/x',
      '/x/local/pair',
    ]) {
      expect(RELAY_PATH.test(no)).toBe(false);
    }
  });

  test('ids, codes and tunnel addresses have one shape', () => {
    expect(COMPUTER_ID.test('0123456789abcdef')).toBe(true);
    expect(COMPUTER_ID.test('0123456789abcde')).toBe(false);
    expect(PAIRING_CODE.test('ABCD-2345')).toBe(true);
    for (const bad of ['abcd-2345', 'ABCD2345', 'ABCO-2345', 'ABCD-2341']) expect(PAIRING_CODE.test(bad)).toBe(false);
    expect(QUICK_TUNNEL.test('https://quiet-river-demo.trycloudflare.com')).toBe(true);
    for (const bad of [
      'http://a.trycloudflare.com',
      'https://a.trycloudflare.com/mcp',
      'https://a.trycloudflare.com.evil.com',
      'https://trycloudflare.com',
      'https://-a.trycloudflare.com',
      'https://a.b.trycloudflare.com',
    ]) {
      expect(QUICK_TUNNEL.test(bad)).toBe(false);
    }
  });

  test('what the computer and the hub say to each other is checked', () => {
    expect(PairRequest.safeParse({ code: 'ABCD-2345', agent: 'sara', name: 'laptop' }).success).toBe(true);
    expect(PairRequest.safeParse({ code: 'ABCD-2345', agent: 'sara', name: 'laptop', token: 'short' }).success).toBe(
      false,
    );
    expect(ReportRequest.parse({ url: 'https://a.trycloudflare.com' })).toEqual({
      url: 'https://a.trycloudflare.com',
      why: '',
    });
    expect(ReportRequest.safeParse({ url: 'https://example.com', token: TOKEN }).success).toBe(false);
  });

  test('a connector name is suggested from the computer’s name', () => {
    expect(connectorName('Saras-MacBook-Pro.local')).toBe('saras-macbook-pro');
    expect(connectorName('DESKTOP_8F2K')).toBe('desktop-8f2k');
    expect(connectorName('1234')).toBe('my-computer');
    expect(connectorName('x')).toBe('my-computer');
  });
});

describe('the release the install command pins', () => {
  test('the app, the shared tag and both install scripts name the same release, and the command is fetched from it', async () => {
    const dir = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'local');
    const app = JSON.parse(await Bun.file(join(dir, 'package.json')).text()) as { version: string };
    expect(LOCAL_VERSION).toBe(app.version);
    expect(await Bun.file(join(dir, 'install.sh')).text()).toContain(`\nTAG=${LOCAL_TAG}\n`);
    expect(await Bun.file(join(dir, 'install.ps1')).text()).toContain(`\n$tag = '${LOCAL_TAG}'\n`);
    for (const system of ['mac', 'windows', 'linux'] as const) {
      const command = installCommand(system, { hub: 'https://relay.example.com', agent: 'sara', code: 'ABCD-2345' });
      expect(command).toContain(`/agentlab/${LOCAL_TAG}/apps/local/install.`);
      expect(command).not.toContain('/main/');
    }
  });
});
