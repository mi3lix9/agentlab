import { describe, expect, it } from 'vitest';
import { fromSlack, linksIn, tidy, unlinked } from '@/shared/utils/markdown';

describe('Slack markup as Markdown', () => {
  it('lifts links out of a line and leaves their words', () => {
    const s = 'Review posted on [example/app#12](https://github.com/example/app/pull/12) · 2 findings';
    expect(linksIn(s)).toEqual([['example/app#12', 'https://github.com/example/app/pull/12']]);
    expect(unlinked(s)).toBe('Review posted on example/app#12 · 2 findings');
  });

  it('reads Slack bold, strike, links and escapes the way Slack shows them', () => {
    expect(fromSlack('*1,224 live trees* in ~Jeddah~ Riyadh')).toBe('**1,224 live trees** in ~~Jeddah~~ Riyadh');
    expect(fromSlack('see <https://x.io/a|the deal> and <https://y.io>')).toBe(
      'see [the deal](https://x.io/a) and https://y.io',
    );
    expect(fromSlack('in <#C123|general> &amp; <!here> a &lt; b')).toBe('in #general & @here a < b');
  });

  it('leaves code exactly as written and a lone star alone', () => {
    expect(fromSlack('run `a*b*c` then ```*x*```')).toBe('run `a*b*c` then ```*x*```');
    expect(fromSlack('5 * 3 = 15')).toBe('5 * 3 = 15');
  });

  it('turns shortcodes into emoji outside code', () => {
    expect(tidy('External-safe :white_check_mark: `:x:`')).toBe('External-safe ✅ `:x:`');
    expect(tidy('<https://a.io|A>')).toBe('[A](https://a.io)');
  });
});
