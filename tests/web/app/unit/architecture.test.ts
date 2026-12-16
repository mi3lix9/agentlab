// What the web app's code may not grow back. Import boundaries are oxlint's (no-restricted-imports in
// .oxlintrc.web.json) and scripts/boundaries.ts's.
const sources = {
  ...import.meta.glob<string>('../../../../apps/web/src/**/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
  ...import.meta.glob<string>('../../../../packages/ui/src/**/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
};

// the web app's files by their path in apps/web/src, the design system's as ui/<path in packages/ui/src>
const files = Object.entries(sources).map(([path, text]) => ({
  path: path.replace(/^(?:\.\.\/)+apps\/web\/src\//, '').replace(/^(?:\.\.\/)+packages\/ui\/src\//, 'ui/'),
  text,
}));
// the unit tests' setup uses a ds export too (it clears the toasts after every test)
const support = Object.values(
  import.meta.glob<string>('../../support/setup.ts', { query: '?raw', import: 'default', eager: true }),
);

/** Each file (outside `allowed`) where `pattern` matches, with what it matched. */
function offenders(pattern: RegExp, allowed: (path: string) => boolean = () => false): string[] {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return files.flatMap(({ path, text }) => {
    if (allowed(path)) return [];
    const hits = [...text.matchAll(global)].map((m) => m[0].trim().slice(0, 60));
    return hits.length ? [`${path}: ${hits.join(' | ')}`] : [];
  });
}

// the design system and the parts that left it for the one feature (or the few) they draw
const inDs = (path: string) => path.startsWith('ui/') || /^(?:shared|features\/[^/]+)\/components\//.test(path);
const inUi = (path: string) => path.startsWith('ui/');
// screens and the shell compose ds only (DESIGN.md); the gallery shows every primary on purpose
const composed = (path: string) => /^features\/[^/]+\/screens\//.test(path) || path.startsWith('app/shell/');
const notComposed = (path: string) => !composed(path);

describe('architecture', () => {
  it('sees the whole app', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter(({ path }) => composed(path)).length).toBeGreaterThan(10);
  });

  it('reads what the hub derives instead of deriving it again', () => {
    // the hub's screens.outcome (pulls[].outcome) and its case filters (cases[].open, cases[].needsYou)
    expect(offenders(/\b(?:function|const|let)\s+(?:outcomeOf|isOpen|needsYou|copyBusy)\b/)).toEqual([]);
  });

  it('keeps colours in the theme', () => {
    // the palette, and the phone's status bar painted before any style loads, are ui's theme.ts
    const exempt = (path: string) => path === 'ui/theme.ts';
    expect(offenders(/['"`\s(]#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/, exempt)).toEqual([]);
  });

  it('draws motion, gradients and colour mixes only in ds/', () => {
    expect(offenders(/stylex\.keyframes|repeating-linear-gradient|color-mix\(/, inDs)).toEqual([]);
  });

  it("takes the hub's shapes from its contracts as types, and values only from core's rules", () => {
    // scripts/boundaries.ts also holds every name the hub's contracts export to this
    expect(offenders(/\btype\s+Tone\s*=/)).toEqual([]);
    const value =
      /^(?:import|export)\s+(?!type\b)[^;]*from\s+'@agentlab\/(?!core\/(?:[a-z]+-rules|chat-apps|emoji)'|ui(?:\/[\w.]+)?')[^']+';$/m;
    expect(offenders(value)).toEqual([]);
  });

  it('lets ds read api only for its types', () => {
    const api = /^import\s+(?!type\b)[^;]*from\s+'(?:\.\.\/)+(?:shared\/)?api\/[^']+';$/m;
    expect(offenders(api, (path) => !inDs(path))).toEqual([]);
  });

  it('has one primitive per visual concept, in ds/', () => {
    const shadows =
      /\b(?:function|const)\s+(?:Callout|Notice|LiveLine|LiveEdge|Blink|PulseDot|Kbd|Avatar|Faces|Tiles|Tile|StatGrid|Disclosure|FoldRow)\b/;
    expect(offenders(shadows, inDs)).toEqual([]);
    // a hand-built hairline grid: cells on a 1px gap over the line colour, or ringing themselves
    expect(offenders(/gap: 1,\s*(?:padding: 1|backgroundColor: colors\.line)\b|boxShadow: `0 0 0 1px/, inDs)).toEqual(
      [],
    );
    expect(offenders(/<kbd\b/, inDs)).toEqual([]);
  });

  it('asks for idle time only where Safari, which has none, gets a fallback', () => {
    const unguarded = files.filter(
      ({ text }) => text.includes('requestIdleCallback(') && !text.includes('typeof requestIdleCallback'),
    );
    expect(unguarded.map(({ path }) => path)).toEqual([]);
  });

  it('formats times, dates and sizes in shared/utils/format only', () => {
    const allowed = (path: string) => path === 'shared/utils/format.ts';
    expect(offenders(/\.toLocale(?:Date|Time)?String\(/, allowed)).toEqual([]);
    expect(offenders(/\/\s*1024\b/, allowed)).toEqual([]);
  });

  it('names the chat apps in shared/utils/companion only', () => {
    const allowed = (path: string) => path === 'shared/utils/companion.ts';
    expect(offenders(/'(?:Slack|Telegram|WhatsApp)'|\[\s*'(?:slack|telegram|whatsapp)'\s*,/, allowed)).toEqual([]);
  });

  it('lets no screen pick a chat app by its id: what an app does differently is CHAT_APPS', () => {
    expect(offenders(/'(?:slack|telegram|whatsapp)'/, notComposed)).toEqual([]);
  });

  it('links a WhatsApp phone in one place: LinkWhatsApp', () => {
    // whoever links their phone is whom its companions act as: one card asks for the link and shows it
    const card = (path: string) => path === 'features/channels/screens/LinkWhatsApp.tsx';
    expect(offenders(/\/whatsapp-link\b/, card)).toEqual([]);
  });

  describe('the design system (apps/web/DESIGN.md)', () => {
    it('styles nothing in a screen: no inline styles, px, font sizes or families', () => {
      // a page's entry animation moves it in px (WAAPI keyframes, not a style)
      const entry = (path: string) => notComposed(path) || path === 'app/shell/Shell.tsx';
      expect(offenders(/\bstyle=\{|\bclassName=|\bfont(?:Size|Family|Weight)\b/, notComposed)).toEqual([]);
      expect(offenders(/\b\d+(?:\.\d+)?px\b/, entry)).toEqual([]);
    });

    it('puts a control at the end of its row, never stacked under a label', () => {
      // a switch is a SwitchRow; a field or menu is a Row's trailing; a bare <label> or <Switch> is a one-off form
      expect(offenders(/<label\b|<Switch\b(?!Row)/, notComposed)).toEqual([]);
      expect(
        offenders(
          /<\/(?:Text|SectionHeader|Footnote)>\s*<(?:TextField|SegmentedControl|ChipMenu|ToggleChip|Select)\b/,
          notComposed,
        ),
      ).toEqual([]);
    });

    it('has at most one primary button on a screen', () => {
      const screens = files.filter(({ path }) => composed(path) && path !== 'features/design/screens/Design.tsx');
      const many = screens
        .filter(({ text }) => (text.match(/variant="filled"/g) ?? []).length > 1)
        .map(({ path }) => path);
      expect(many).toEqual([]);
    });

    it('sets mono only on identifiers', () => {
      const mono = files.flatMap(({ path, text }) =>
        [...text.matchAll(/<Mono>([\s\S]*?)<\/Mono>/g)].map((m) => ({ path, inside: m[1] ?? '' })),
      );
      const words = mono.filter(
        ({ inside }) => !/^\{[\w.]*\b(?:identifier|id|ref|sha|key|code)\}$|^[A-Z]+-\d+$/.test(inside.trim()),
      );
      expect(words.map(({ path, inside }) => `${path}: ${inside}`)).toEqual([]);
      // code, logs and identifiers: set in ds only
      expect(offenders(/font\.mono\b/, inDs)).toEqual([]);
    });

    it('uses every ui export somewhere else', () => {
      const exported = files
        .filter(({ path }) => inUi(path) && path !== 'ui/index.ts')
        .flatMap(({ path, text }) =>
          [...text.matchAll(/^export\s+(?:const|function|type|interface)\s+(\w+)/gm)].map((m) => ({
            path,
            name: m[1] ?? '',
          })),
        );
      // the index re-exports everything, so it never counts as a use
      const unused = exported.filter(
        ({ path, name }) =>
          !files.some((f) => f.path !== path && f.path !== 'ui/index.ts' && new RegExp(`\\b${name}\\b`).test(f.text)) &&
          !support.some((text) => new RegExp(`\\b${name}\\b`).test(text)),
      );
      expect(exported.length).toBeGreaterThan(50);
      expect(unused.map(({ path, name }) => `${path}: ${name}`)).toEqual([]);
    });
  });
});
