// What the GC removes: agentlab's images and volumes nothing uses, never the tags the stacks run or a rollback needs,
// never anything else on the host; the build cache down to its cap.
import { describe, expect, test } from 'bun:test';
import {
  buildCacheBytes,
  dockerBytes,
  gcPlan,
  imageBytes,
  isAgentlabVolume,
  pruneCache,
  prunedBytes,
  SystemDf,
  unusedImages,
  unusedVolumes,
  volumeBytes,
} from '#packages/platform/src/storage/docker.ts';

describe("Docker's share", () => {
  test("reads Docker's decimal sizes", () => {
    expect(dockerBytes('571.7MB')).toBe(571_700_000);
    expect(dockerBytes('12.29kB')).toBe(12_290);
    expect(dockerBytes('0B')).toBe(0);
    expect(dockerBytes('N/A')).toBe(0);
  });

  test("counts only agentlab's images and volumes, shared layers once", () => {
    const df = SystemDf.parse({
      Images: [
        {
          ID: 'a',
          Repository: 'agentlab/hub',
          Tag: 'latest',
          Size: '',
          SharedSize: '300MB',
          UniqueSize: '200MB',
          Containers: '1',
        },
        {
          ID: 'b',
          Repository: 'agentlab-check-ts',
          Tag: '1',
          Size: '',
          SharedSize: '300MB',
          UniqueSize: '500MB',
          Containers: '0',
        },
        {
          ID: 'c',
          Repository: 'jellyfin/jellyfin',
          Tag: 'latest',
          Size: '',
          SharedSize: '0B',
          UniqueSize: '2GB',
          Containers: '1',
        },
      ],
      Volumes: [
        { Name: 'agentlab-hub-bun-1', Labels: '', Size: '100MB', Links: '0' },
        { Name: 'run-1', Labels: 'agentlab.check=1', Size: '1MB', Links: '0' },
        { Name: 'coolify-db', Labels: 'x=y', Size: '1GB', Links: '1' },
      ],
      BuildCache: [{ Size: '1GB', InUse: 'false' }],
    });
    expect(imageBytes(df)).toBe(1_000_000_000);
    expect(volumeBytes(df)).toBe(101_000_000);
    expect(buildCacheBytes(df)).toBe(1e9);
    expect(isAgentlabVolume({ Name: 'coolify-db', Labels: '' })).toBe(false);
  });
});

function image(Repository: string, Tag: string, ID: string, UniqueSize: string, Containers = '0') {
  return { ID, Repository, Tag, Size: UniqueSize, SharedSize: '0B', UniqueSize, Containers };
}

const df = SystemDf.parse({
  Images: [
    image('agentlab/agent', 'latest', 'sha256:agent', '5GB', '1'),
    image('agentlab/agent', 'previous', 'sha256:old-agent', '5GB'),
    image('agentlab/hub', 'latest', 'sha256:hub', '400MB'),
    image('agentlab/gate', 'runtime', 'sha256:gate-runtime', '100MB'),
    image('agentlab/hub', 'test-123', 'sha256:hub-test', '200MB'),
    image('agentlab/hub', 'run-1', 'sha256:hub-run', '200MB', '2'),
    image('agentlab/docket', 'test-123', 'sha256:hub', '400MB'),
    image('agentlab-check-ts', '1.4.5', 'sha256:check', '570MB'),
    image('agentlab/valkey', '9.2.0', 'sha256:valkey-old', '80MB'),
    image('agentlab/valkey', '9.10.1', 'sha256:valkey-new', '80MB'),
    image('<none>', '<none>', 'sha256:dangling-ours', '1GB'),
    image('<none>', '<none>', 'sha256:dangling-other', '1GB'),
    image('agentlab/gate', '<none>', 'sha256:gate-untagged', '100MB'),
    image('jellyfin/jellyfin', 'latest', 'sha256:jelly', '2GB'),
    image('coollabsio/coolify', '4.7.10', 'sha256:coolify', '800MB'),
  ],
  Volumes: [
    { Name: 'agentlab-check-ts-cache', Labels: '', Size: '211MB', Links: '0' },
    { Name: 'run-1', Labels: 'agentlab.check=1', Size: '1MB', Links: '0' },
    { Name: 'agentlab-hub-web-modules', Labels: '', Size: '300MB', Links: '1' },
    { Name: 'coolify-db', Labels: 'x=y', Size: '1GB', Links: '0' },
  ],
  BuildCache: [
    { Size: '8GB', InUse: 'false' },
    { Size: '4GB', InUse: 'false' },
  ],
});

describe('the GC', () => {
  test("removes agentlab's unused images, keeping what the stacks run, the rollback image and the newest Valkey", () => {
    const names = unusedImages(df, new Set(['sha256:dangling-ours'])).map((r) => r.name);
    expect(names).toEqual([
      'agentlab/hub:test-123',
      'agentlab/docket:test-123',
      'agentlab-check-ts:1.4.5',
      'agentlab/valkey:9.2.0',
      'sha256:dangling-ours',
      'sha256:gate-untagged',
    ]);
  });

  test('never touches an image a container uses, or one agentlab did not build', () => {
    const names = unusedImages(df).map((r) => r.name);
    for (const kept of [
      'agentlab/hub:run-1',
      'agentlab/gate:runtime', // built, not started yet: the next deploy runs it
      'jellyfin/jellyfin:latest',
      'coollabsio/coolify:4.7.10',
    ]) {
      expect(names).not.toContain(kept);
    }
    expect(names).not.toContain('sha256:dangling-other');
    expect(names).not.toContain('sha256:dangling-ours');
  });

  test('counts an image once, and not at all while a kept tag holds it', () => {
    const bytes = Object.fromEntries(unusedImages(df).map((r) => [r.name, r.bytes]));
    expect(bytes['agentlab/docket:test-123']).toBe(0); // the same image as agentlab/hub:latest
    expect(bytes['agentlab/hub:test-123']).toBe(200e6);
  });

  test("removes agentlab's volumes nothing uses, and no other", () => {
    expect(unusedVolumes(df)).toEqual([
      { name: 'agentlab-check-ts-cache', bytes: 211e6 },
      { name: 'run-1', bytes: 1e6 },
    ]);
  });

  test('prunes the build cache down to its cap', () => {
    expect(gcPlan(df, 10e9).cacheOver).toBe(2e9);
    expect(gcPlan(df, 20e9).cacheOver).toBe(0);
    expect(pruneCache(10e9)).toEqual(['docker', 'builder', 'prune', '-f', '--max-used-space', '10000000000']);
    expect(pruneCache(10e9, true)).toContain('--keep-storage');
    expect(prunedBytes('ID\tRECLAIMABLE\nabc\t1GB\nTotal:\t2.5GB\n')).toBe(2.5e9);
    expect(prunedBytes('Total reclaimed space: 300MB')).toBe(300e6);
    expect(prunedBytes('')).toBe(0);
  });
});
