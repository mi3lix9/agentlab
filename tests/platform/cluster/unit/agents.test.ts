import { describe, expect, test } from 'bun:test';
import {
  agentIds,
  agents,
  companions,
  isHostAgent,
  ownerOf,
  owners,
  withHostAgent,
} from '#packages/platform/src/cluster/index.ts';
import { exampleCluster } from '#packages/platform/src/cluster/testing.ts';

describe('the agents a cluster lists', () => {
  test('are read by id, with their owners lowercased and grouped in cluster.json order', () => {
    const c = exampleCluster();
    expect(agentIds(c)).toEqual(['sara', 'sara-side', 'adam']);
    expect([...agents(c).keys()]).toEqual(['sara', 'sara-side', 'adam']);
    expect(ownerOf(c, 'sara-side')).toBe('sara@example.com');
    expect(ownerOf(c, 'nobody')).toBe('');
    expect(owners(c).get('sara@example.com')).toEqual(['sara', 'sara-side']);
    expect(companions(c)).toEqual(
      new Map([
        ['helper', 'sara'],
        ['leafy', 'adam'],
      ]),
    );
  });

  test('the host agent is listed once, only on the cluster read with it, and runs on the host', () => {
    const c = exampleCluster();
    const raw = {
      host_agent: {
        id: 'host',
        owner: 'Admin@example.com',
        upstream: 'http://10.207.0.1',
        publish: { t3: 7181, bad: 'x' },
      },
    };
    const withHost = withHostAgent(c, raw);
    expect(agentIds(withHost)).toEqual([...agentIds(c), 'host']);
    expect(agents(withHost).get('host')?.publish).toEqual({ t3: 7181 });
    expect(isHostAgent(withHost, 'host')).toBe(true);
    expect(isHostAgent(withHost, 'sara')).toBe(false);
    expect(isHostAgent(c, 'host')).toBe(false);
    expect(withHostAgent(c, {})).toBe(c);
    expect(withHostAgent(c, { host_agent: { id: 'sara' } })).toBe(c);
  });
});
