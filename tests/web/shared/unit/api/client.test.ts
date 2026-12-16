import { vi } from 'vitest';
import { api, ApiError } from '@/shared/api/client';
import type { Board as DocketBoard } from '@agentlab/core/docket';

// Docket's board is asked for again every few seconds: with the version the page has, so an unchanged board is a 304
// and the page keeps its copy. A refusal that one tap can clear carries its offer.

const board = { version: 'v1', issues: [] } as unknown as DocketBoard;

describe('the hub client', () => {
  it('asks for a board with the version it has, and keeps its copy on a 304', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValueOnce(Response.json(board));
    const first = await api.docketBoard('ENG');
    expect(first.version).toBe('v1');
    expect(fetch.mock.calls[0]?.[1]).toBeUndefined();

    fetch.mockResolvedValueOnce(new Response(null, { status: 304 }));
    await expect(api.docketBoard('ENG', first)).resolves.toBe(first);
    const asked = fetch.mock.calls[1]?.[1];
    expect(new Headers(asked?.headers).get('If-None-Match')).toBe('W/"v1"');
    expect(asked?.cache).toBe('no-store');

    const changed = { ...board, version: 'v2' };
    fetch.mockResolvedValueOnce(Response.json(changed));
    await expect(api.docketBoard('ENG', first)).resolves.toMatchObject({ version: 'v2' });
  });

  it('carries a refusal’s grant offer', async () => {
    const offer = { kind: 'grant', board: 'b1', key: 'DES', agent: 'admin', name: 'QA', level: 'read' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({ error: 'admin can’t read this board', offer }, { status: 400 })),
    );
    const refused = await api.docketAct('comment', { issue: 'x', body: '@qa hi' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).message).toBe('admin can’t read this board');
    expect((refused as ApiError).offer).toEqual(offer);
  });
});
