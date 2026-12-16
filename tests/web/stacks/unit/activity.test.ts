import type { Event } from '@agentlab/core/hub-parts';
import { notable } from '@/features/stacks/utils/activity';

const ev = (at: number, kind: string, ok: boolean, group?: Event['group']): Event => ({
  at,
  kind,
  title: kind,
  ok,
  source: 'server',
  group,
});

describe('what System calls worth seeing', () => {
  it('a failure a later run of the same kind put right is not, one still standing is', () => {
    const all = [ev(3, 'deps', true), ev(2, 'deps', false), ev(1, 'backup', false)]; // newest first
    expect(all.filter(notable).map((e) => e.kind)).toEqual(['backup']);
  });

  it('storage work always is, even when it went fine', () => {
    expect([ev(2, 'convert', true, 'storage'), ev(1, 'deps', true)].filter(notable).map((e) => e.kind)).toEqual([
      'convert',
    ]);
  });
});
