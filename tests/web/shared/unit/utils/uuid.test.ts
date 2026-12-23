import { randomUuid } from '@/shared/utils/uuid';

const V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

describe('random ids', () => {
  it('are version 4 UUIDs where the page is secure', () => {
    expect(randomUuid()).toMatch(V4);
    expect(randomUuid()).not.toBe(randomUuid());
  });

  it('are still made on a plain-http page, where crypto.randomUUID does not exist (the hub framed on a private address)', () => {
    const real = crypto;
    const getRandomValues: Crypto['getRandomValues'] = (bytes) => real.getRandomValues(bytes);
    vi.stubGlobal('crypto', { getRandomValues });
    const ids = Array.from({ length: 50 }, randomUuid);
    expect(ids.every((id) => V4.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(50);
  });
});
