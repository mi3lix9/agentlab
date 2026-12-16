import { foldRuns } from '@/shared/utils/fold';

const log = (n: number) => ({ key: `log-${n}`, log: true });
const comment = (n: number) => ({ key: `c-${n}`, log: false });
const isLog = (x: { log: boolean }) => x.log;
const shape = (xs: ReturnType<typeof foldRuns<{ key: string; log: boolean }>>) =>
  xs.map((x) => ('fold' in x ? `…${x.hidden.length}` : x.key));

describe('folding activity', () => {
  it('keeps the first and last of a run between comments and folds the middle', () => {
    const items = [log(1), log(2), log(3), log(4), log(5), comment(1), log(6), log(7), log(8), comment(2)];
    expect(shape(foldRuns(items, isLog, new Set()))).toEqual([
      'log-1',
      '…3',
      'log-5',
      'c-1',
      'log-6',
      'log-7',
      'log-8',
      'c-2',
    ]);
  });

  it('keeps the newest three at the end', () => {
    const items = [comment(1), ...[1, 2, 3, 4, 5, 6, 7].map(log)];
    expect(shape(foldRuns(items, isLog, new Set()))).toEqual(['c-1', 'log-1', '…3', 'log-5', 'log-6', 'log-7']);
  });

  it('leaves a run alone when one item would fold', () => {
    expect(shape(foldRuns([log(1), log(2), log(3), comment(1)], isLog, new Set()))).toEqual([
      'log-1',
      'log-2',
      'log-3',
      'c-1',
    ]);
  });

  it('shows a fold in place once opened, and handles an empty list', () => {
    const items = [log(1), log(2), log(3), log(4), log(5), comment(1)];
    expect(shape(foldRuns(items, isLog, new Set(['log-2'])))).toEqual([
      'log-1',
      'log-2',
      'log-3',
      'log-4',
      'log-5',
      'c-1',
    ]);
    expect(foldRuns([], isLog, new Set())).toEqual([]);
  });
});
