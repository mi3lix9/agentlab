import type { PoolAccount } from '@agentlab/core/accounts';
import { poolDetail, usageWindows } from '@/features/sign-ins/screens/signIns';

const now = 1_800_000_000_000;
const account: PoolAccount = {
  name: 'work@example.com',
  provider: 'claude',
  disabled: false,
  current: true,
  problem: '',
  resting: '',
  windows: [
    { label: '5 hours', used: 42, resetsAt: now + 7_200_000 },
    { label: 'Week', used: 61.5, resetsAt: null },
  ],
};

describe('the account pool', () => {
  it('gives each usage window a bar with when it resets, nothing when that is unknown or past', () => {
    expect(usageWindows(account, now)).toEqual([
      { label: '5 hours', used: 42, resets: '2 h' },
      { label: 'Week', used: 61.5, resets: '' },
    ]);
    expect(
      usageWindows({ ...account, windows: [{ label: '5 hours', used: 10, resetsAt: now - 5000 }] }, now)[0]?.resets,
    ).toBe('');
  });

  it('says why an account is held, else its provider, else that its quota is coming', () => {
    expect(poolDetail({ ...account, problem: 'Sign in again.' })).toBe('Sign in again.');
    expect(poolDetail({ ...account, resting: 'near its 5-hour limit' })).toBe('near its 5-hour limit');
    expect(poolDetail(account)).toBe('Claude');
    expect(poolDetail({ ...account, windows: [] })).toBe('Quota shows after its first use');
  });
});
