// image/qa-plan.ts (`qa-browser shots <plan.json>`): the plan it reads and the picture sheets it draws.
import { describe, expect, test } from 'bun:test';
import { blocked, settle, sheets } from '#image/qa-plan.ts';

const shot = (variant: string, app: string, width: number, problems: string[] = []) => ({
  page: 'home',
  app,
  variant,
  width,
  file: `${variant}-${app}-${width}`,
  problems,
});

describe('the plan', () => {
  test('gets its defaults, and its widths from wide to narrow, as the page is resized', () => {
    const plan = settle({ apps: { head: 'http://localhost:1' }, pages: { home: '/', list: { path: '/list' } } });
    expect(plan.widths).toEqual([1440, 390, 320]);
    expect(plan.variants).toEqual([['default', {}]]);
    expect(plan.pages[0]).toEqual(['home', { path: '/' }]);
    expect(settle({ apps: { a: 'x' }, pages: { b: '/' }, widths: [320, 1440] }).widths).toEqual([1440, 320]);
  });

  test('is refused without pages, and with a name that is no file name', () => {
    expect(() => settle({ apps: { head: 'x' }, pages: {} })).toThrow('"apps" and "pages"');
    expect(() => settle({ apps: { head: 'x' }, pages: { '../home': '/' } })).toThrow('../home');
  });

  test('blocks a host and everything below it', () => {
    expect(blocked(['example.com'])).toEqual(['*://example.com/*', '*://*.example.com/*']);
  });
});

describe('the sheets of a page', () => {
  test('put the copies side by side per width, two variants to a sheet, and mark what looks wrong', () => {
    const shots = ['en', 'ar', 'pt'].flatMap((v) => [
      shot(v, 'head', 390, v === 'ar' ? ['404 GET /x'] : []),
      shot(v, 'base', 390),
      shot(v, 'head', 1440),
    ]);
    const drawn = sheets(shots, (file) => `picture:${file}`);
    expect(drawn).toHaveLength(2);
    expect([...(drawn[0] ?? '').matchAll(/picture:([\w-]+)/g)].map((m) => m[1])).toEqual([
      'en-head-1440',
      'en-base-390',
      'en-head-390',
      'ar-head-1440',
      'ar-base-390',
      'ar-head-390',
    ]);
    expect(drawn[0]?.match(/class="bad"/g)).toHaveLength(1);
    expect(drawn[1]).not.toContain('class="bad"');
  });
});
