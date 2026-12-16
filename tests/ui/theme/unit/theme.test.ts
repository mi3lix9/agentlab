const theme =
  Object.values(
    import.meta.glob<string>('../../../../packages/ui/src/theme.ts', { query: '?raw', import: 'default', eager: true }),
  )[0] ?? '';

// Every text colour reads at WCAG AA (4.5:1) on the surfaces it sits on, in light, dark and Increase Contrast.
type Pair = [light: string, dark: string];

/** A role's light and dark hexes: its default, or its Increase Contrast value with `contrast`. */
function role(name: string, contrast = false): Pair {
  const line = new RegExp(`^\\s*${name}: (.*)$`, 'm').exec(theme)?.[1] ?? '';
  const values = [...line.matchAll(/light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)/g)].map((m): Pair => [
    m[1] ?? '',
    m[2] ?? '',
  ]);
  const plain = /^'(#[0-9a-f]{6})'/.exec(line)?.[1];
  if (plain) return [plain, plain];
  const value = contrast ? (values[1] ?? values[0]) : values[0];
  if (!value) throw new Error(`no colour for ${name}`);
  return value;
}

const luminance = (hex: string) => {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

const TEXT = ['fg', 'muted', 'faint', 'accent', 'ok', 'warn', 'bad', 'info'];
const SURFACES = ['bg', 'panel', 'raised'];

describe('the hub’s colours', () => {
  it.each(
    [false, true].flatMap((contrast) =>
      TEXT.map((text) => ({ text, contrast, with: contrast ? ' with Increase Contrast' : '' })),
    ),
  )('$text reads on every surface$with', ({ text, contrast }) => {
    for (const surface of SURFACES)
      for (const side of [0, 1] as const) {
        const got = ratio(role(text, contrast)[side], role(surface)[side]);
        expect({ text, surface, side, ok: got >= 4.5 }).toEqual({ text, surface, side, ok: true });
      }
  });

  it('puts readable text on the filled buttons', () => {
    for (const fill of ['accentFill', 'badFill'])
      for (const side of [0, 1] as const)
        expect(ratio(role('onAccent')[side], role(fill)[side])).toBeGreaterThanOrEqual(4.5);
  });

  it('makes Increase Contrast stronger, never weaker', () => {
    for (const name of ['muted', 'faint', 'line', 'line2'])
      for (const side of [0, 1] as const)
        expect(ratio(role(name, true)[side], role('bg')[side])).toBeGreaterThan(
          ratio(role(name)[side], role('bg')[side]),
        );
  });
});
