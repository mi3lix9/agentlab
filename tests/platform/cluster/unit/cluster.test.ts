import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClusterFile,
  ClusterJson,
  companionAgent,
  hubUrls,
  readCluster,
  shortened,
} from '#packages/platform/src/cluster/index.ts';
import { isAgentId, isCompanionName } from '@agentlab/core/names';
import { exampleCluster } from '#packages/platform/src/cluster/testing.ts';

const dir = mkdtempSync(join(tmpdir(), 'cluster-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('names', () => {
  test('agent ids: lowercase, no reserved names', () => {
    expect(isAgentId('sara')).toBe(true);
    expect(isAgentId('s')).toBe(true);
    expect(isAgentId('sara-side')).toBe(true);
    expect(isAgentId('hub')).toBe(false);
    expect(isAgentId('Sara')).toBe(false);
    expect(isAgentId('sara-')).toBe(false);
  });

  test('companion names', () => {
    expect(isCompanionName('leafy')).toBe(true);
    expect(isCompanionName('a')).toBe(false);
    expect(isCompanionName('../x')).toBe(false);
  });
});

describe('addresses', () => {
  test('plain-http links take the short tailnet name in place of the full one, any other host as it is', () => {
    const c = { ...exampleCluster(), domain: 'box.tail1234.ts.net', short_host: 'box' };
    expect(shortened(c, 'box.tail1234.ts.net')).toBe('box');
    expect(shortened(c, 'BOX.tail1234.ts.net')).toBe('box');
    expect(shortened(c, '100.64.0.7')).toBe('100.64.0.7');
    expect(shortened(c, 'other.tail1234.ts.net')).toBe('other.tail1234.ts.net');
    expect(shortened({ ...c, short_host: '' }, 'box.tail1234.ts.net')).toBe('box.tail1234.ts.net');
  });

  test("the hub's address: published on the short name with the full one kept, HTTPS on its own name", () => {
    const c = { ...exampleCluster(), domain: 'box.tail1234.ts.net', short_host: 'box' };
    expect(hubUrls({ ...c, hub: { ...c.hub, publish: 7190 } })).toEqual({
      url: 'http://box:7190',
      full: 'http://box.tail1234.ts.net:7190',
    });
    expect(hubUrls(c)).toEqual({ url: 'https://agents-hub.example.com', full: 'https://agents-hub.example.com' });
  });

  test('the T3 frontend names the hub as people reach it: http on a published port, https otherwise', () => {
    const c = { ...exampleCluster(), domain: 'box.tail1234.ts.net', short_host: 'box' };
    const published = { ...c, hub: { ...c.hub, publish: 7190 } };
    expect(hubUrls(c).full).toBe('https://agents-hub.example.com');
    expect(hubUrls(published).full).toBe('http://box.tail1234.ts.net:7190');
    const tailnet = {
      ...c,
      hub_domain: c.domain,
      auth: { ...c.auth, ingress: 'tailscale' as const, hub_port: 8443 },
    };
    expect(hubUrls(tailnet).full).toBe('https://box.tail1234.ts.net:8443');
  });
});

describe('cluster.json', () => {
  test('the example is valid and finds a companion agent', () => {
    const cluster = ClusterJson.parse(exampleCluster());
    expect(companionAgent(cluster, 'leafy')).toBe('adam');
    expect(companionAgent(cluster, 'nobody')).toBeUndefined();
  });

  test('a chat app the cluster does not know is refused', () => {
    const channel = { id: 'adam-irc', app: 'irc', owner: 'adam', label: 'IRC', attach: [] };
    expect(() => ClusterJson.parse({ ...exampleCluster(), channels: [channel] })).toThrow();
    expect(() => ClusterJson.parse({ ...exampleCluster(), channels: [{ ...channel, app: 'slack' }] })).not.toThrow();
  });

  test('a broken file keeps the last good one; none ever read is an error', () => {
    const path = join(dir, 'cluster.json');
    const errors: string[] = [];
    const file = new ClusterFile(path, (why) => errors.push(why));
    expect(() => file.get()).toThrow();
    writeFileSync(path, JSON.stringify(exampleCluster()));
    expect(file.get().name).toBe('example');
    writeFileSync(path, '{"name": ');
    expect(file.get().name).toBe('example');
    expect(errors.length).toBe(2);
    writeFileSync(path, JSON.stringify({ ...exampleCluster(), name: 'renamed' }));
    expect(readCluster(path).name).toBe('renamed');
    expect(file.get().name).toBe('renamed');
  });
});
