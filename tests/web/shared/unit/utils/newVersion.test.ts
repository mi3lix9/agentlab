import { editing, nextStep, type Seen } from '@/shared/utils/newVersion';

const seen = (over: Partial<Seen> = {}): Seen => ({
  mine: 'a1',
  server: 'b2',
  returning: false,
  editing: false,
  offered: false,
  reloadedFor: '',
  ...over,
});

describe('a newer hub app', () => {
  it('does nothing while the builds match, or either is unknown', () => {
    expect(nextStep(seen({ server: 'a1', returning: true }))).toBe('none');
    expect(nextStep(seen({ server: '' }))).toBe('none');
    expect(nextStep(seen({ mine: '' }))).toBe('none'); // unbuilt
    expect(nextStep(seen({ mine: 'dev', returning: true }))).toBe('none'); // Vite's dev server
  });

  it('reloads at once when someone comes back to the app and is not editing', () => {
    expect(nextStep(seen({ returning: true }))).toBe('reload');
    expect(nextStep(seen({ returning: true, offered: true }))).toBe('reload');
  });

  it('offers a toast instead mid-use or mid-edit, once per build', () => {
    expect(nextStep(seen())).toBe('offer');
    expect(nextStep(seen({ returning: true, editing: true }))).toBe('offer');
    expect(nextStep(seen({ offered: true }))).toBe('none');
    expect(nextStep(seen({ returning: true, editing: true, offered: true }))).toBe('none');
  });

  it('never reloads twice on its own for one build: a reload that did not bring it offers instead', () => {
    expect(nextStep(seen({ returning: true, reloadedFor: 'b2' }))).toBe('offer');
    expect(nextStep(seen({ returning: true, reloadedFor: 'b1' }))).toBe('reload');
  });
});

describe('editing', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('is a focused text field, not a focused button or checkbox', () => {
    document.body.innerHTML = '<input id="t" /><input id="c" type="checkbox" /><button id="b">Go</button>';
    expect(editing()).toBe(false);
    document.querySelector<HTMLElement>('#c')?.focus();
    expect(editing()).toBe(false);
    document.querySelector<HTMLElement>('#b')?.focus();
    expect(editing()).toBe(false);
    document.querySelector<HTMLElement>('#t')?.focus();
    expect(editing()).toBe(true);
  });

  it('is an open dialog or sheet holding text, not an empty or closed one', () => {
    document.body.innerHTML = '<div role="dialog" data-open><textarea></textarea><input readonly value="kept" /></div>';
    expect(editing()).toBe(false);
    const area = document.querySelector('textarea');
    if (area) area.value = 'half a thought';
    expect(editing()).toBe(true);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    if (dialog) delete dialog.dataset.open;
    expect(editing()).toBe(false);
  });

  it('is a field typed in that still holds its text (a Docket draft), until it is cleared or gone', () => {
    document.body.innerHTML = '<textarea id="draft"></textarea>';
    const area = document.querySelector<HTMLTextAreaElement>('#draft')!;
    area.value = 'A new issue';
    expect(editing()).toBe(false); // filled in by the page, not typed
    area.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editing()).toBe(true);
    area.value = '';
    expect(editing()).toBe(false);
    area.value = 'again';
    area.remove();
    expect(editing()).toBe(false);
  });
});
