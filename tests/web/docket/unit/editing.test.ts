import {
  code,
  continueList,
  endUpload,
  indent,
  isUploading,
  link,
  mentionAt,
  startUpload,
  toggleList,
  toggleQuote,
  toggleTask,
  uploadMark,
  wrap,
} from '@/features/docket/utils/editing';
import { taskIndexAt } from '@/shared/utils/markdown';

// a caret written as | in the text
const at = (s: string) => ({ value: s.replace('|', ''), start: s.indexOf('|'), end: s.indexOf('|') });
const shown = (e: { value: string; start: number; end: number } | null) =>
  e && (e.start === e.end ? `${e.value.slice(0, e.start)}|${e.value.slice(e.start)}` : e.value);

describe('editing', () => {
  it('goes on with a list on Enter: bullets, numbers, tasks; an empty item ends it', () => {
    const enter = (s: string) => {
      const c = at(s);
      return shown(continueList(c.value, c.start, c.end));
    };
    expect(enter('- one|')).toBe('- one\n- |');
    expect(enter('  * nested|')).toBe('  * nested\n  * |');
    expect(enter('9. nine|')).toBe('9. nine\n10. |');
    expect(enter('- [x] done|')).toBe('- [x] done\n- [ ] |');
    expect(enter('- one\n- |')).toBe('- one\n\n|');
    expect(enter('plain|')).toBeNull();
  });

  it('wraps the selection in a mark, or takes it off', () => {
    expect(wrap('make it bold', 8, 12, '**')).toEqual({ value: 'make it **bold**', start: 10, end: 14 });
    expect(wrap('make it **bold**', 10, 14, '**')).toEqual({ value: 'make it bold', start: 8, end: 12 });
    expect(shown(wrap('ab', 1, 1, '_'))).toBe('a_|_b');
  });

  it('makes a link of the selection, with the url typed next or pasted', () => {
    expect(link('see docs', 4, 8)).toEqual({ value: 'see [docs](url)', start: 11, end: 14 });
    expect(shown(link('see docs', 4, 8, 'https://x.dev'))).toBe('see [docs](https://x.dev)|');
  });

  it('turns lines into a list and back, and moves a list item in and out', () => {
    expect(toggleList('a\nb', 0, 3, 'bullet').value).toBe('- a\n- b');
    expect(toggleList('- a\n- b', 0, 7, 'bullet').value).toBe('a\nb');
    expect(toggleList('a\n- b', 0, 5, 'number').value).toBe('1. a\n2. b');
    expect(toggleList('a\n- b', 0, 5, 'task').value).toBe('- [ ] a\n- [ ] b');
    expect(toggleList('- [ ] a\n- [x] b', 0, 15, 'task').value).toBe('a\nb');
    expect(toggleList('- [ ] a', 0, 7, 'bullet').value).toBe('- a');
    expect(indent('- a', 3, 3, false)).toEqual({ value: '  - a', start: 5, end: 5 });
    expect(indent('  - a', 5, 5, true)).toEqual({ value: '- a', start: 3, end: 3 });
    expect(indent('plain', 2, 2, false)).toBeNull();
  });

  it('quotes lines and back, code spans and blocks, and starts a mention at the caret', () => {
    expect(shown(toggleQuote('a\nb', 0, 3))).toBe('> a\n> b|');
    expect(toggleQuote('> a\n> b', 0, 7).value).toBe('a\nb');
    expect(shown(code('ab', 1, 1))).toBe('a`|`b');
    expect(code('run it', 4, 6).value).toBe('run `it`');
    expect(code('a\nb', 0, 3)).toEqual({ value: '```\na\nb\n```', start: 4, end: 7 });
    expect(shown(mentionAt('hi', 2, 2))).toBe('hi @|');
    expect(shown(mentionAt('hi ', 3, 3))).toBe('hi @|');
    expect(shown(mentionAt('', 0, 0))).toBe('@|');
  });

  it('ticks the nth task box, found from where its line starts', () => {
    const body = 'Steps:\n- [ ] one\n- [x] two\n  - [ ] nested';
    expect(toggleTask(body, 0)).toBe('Steps:\n- [x] one\n- [x] two\n  - [ ] nested');
    expect(toggleTask(body, 1)).toBe('Steps:\n- [ ] one\n- [ ] two\n  - [ ] nested');
    expect(taskIndexAt(body, body.indexOf('- [ ] one'))).toBe(0);
    expect(taskIndexAt(body, body.indexOf('- [x] two'))).toBe(1);
    expect(taskIndexAt(body, body.indexOf('- [ ] nested'))).toBe(2);
  });

  it('holds an uploading file’s place on a line of its own, then puts its Markdown there or takes the place away', () => {
    const mark = uploadMark('0a1b2c3d', 'shot [1].png');
    expect(mark).toBe('![Uploading shot 1.png…](#0a1b2c3d)');
    const c = at('Look at this| please');
    const placed = startUpload(c.value, c.start, c.end, mark);
    expect(shown(placed)).toBe(`Look at this\n${mark}|\n please`);
    expect(isUploading(placed.value)).toBe(true);
    // more typed meanwhile is kept; the Markdown takes the place
    const typed = `${placed.value}, thanks`;
    expect(endUpload(typed, mark, '![shot.png](/api/docket/attachment?id=1)')).toBe(
      'Look at this\n![shot.png](/api/docket/attachment?id=1)\n please, thanks',
    );
    expect(isUploading(endUpload(typed, mark, '![a](b)'))).toBe(false);
    // a failure takes the place away with its line
    expect(endUpload(placed.value, mark, '')).toBe('Look at this\n please');
    expect(endUpload(`One\n${mark}`, mark, '')).toBe('One');
    expect(endUpload(mark, mark, '')).toBe('');
    // at the start of an empty text: no blank line before it
    expect(shown(startUpload('', 0, 0, mark))).toBe(`${mark}|`);
    // its place deleted meanwhile: the Markdown goes at the end
    expect(endUpload('Rewritten', mark, '[doc.pdf](/x)')).toBe('Rewritten\n[doc.pdf](/x)');
    expect(endUpload('Rewritten', mark, '')).toBe('Rewritten');
  });
});
