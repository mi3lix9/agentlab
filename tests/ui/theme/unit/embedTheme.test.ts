// oxlint-disable-next-line eslint/no-restricted-imports -- the test holds the embed theme to the kit's own roles
import { colors, font, glass, radius, size, text, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { T3_TOKENS } from '@agentlab/core/embed-rules';
import { applyEmbedTheme } from '@agentlab/ui/theme';

// In embed mode the kit's roles are built from T3's tokens (core's embed-rules), so every part follows T3. The values
// are read from the source: stylex compiles them into the sheet, where a test can't reach them.
const source =
  Object.values(
    import.meta.glob<string>('../../../../packages/ui/src/theme.ts', { query: '?raw', import: 'default', eager: true }),
  )[0] ?? '';

const kit = { Color: colors, Glass: glass, Radius: radius, Type: type, Text: text, Size: size, Font: font };

/** The roles of an embed values object, each with its source text. */
function embed(group: string): Map<string, string> {
  const body = new RegExp(`^const embed${group}Values = \\{\\n([\\s\\S]*?)^\\};`, 'm').exec(source)?.[1] ?? '';
  const roles = new Map<string, string>();
  let role = '';
  for (const line of body.split('\n')) {
    const start = /^ {2}(\w+): ?(.*)$/.exec(line);
    if (start) role = start[1] ?? '';
    if (role && !line.trim().startsWith('//')) roles.set(role, `${roles.get(role) ?? ''}${start ? start[2] : line}`);
  }
  return roles;
}

const tokens = (value: string): string[] => [...value.matchAll(/\bT3\.(\w+)/g)].map((m) => m[1] ?? '');
const roles = (group: object): string[] => Object.keys(group).filter((name) => !name.startsWith('__'));

describe('the embed theme', () => {
  it.each(Object.entries(kit))('gives every %s role of the kit a value', (name, group) => {
    expect([...embed(name).keys()].toSorted()).toEqual(roles(group).toSorted());
  });

  it('reads only tokens T3 sends', () => {
    const used = new Set(Object.keys(kit).flatMap((name) => [...embed(name).values()].flatMap(tokens)));
    expect([...used].filter((name) => !(T3_TOKENS as readonly string[]).includes(name))).toEqual([]);
    expect(used.size).toBeGreaterThan(15);
    // each token of the map has T3's own value as its fallback, for a frame that sends none
    for (const name of used) expect(source).toContain(`${name}: t3('${name}', `);
  });

  it('builds the colour roles from the T3 token that means the same', () => {
    const from: Record<string, string> = {
      bg: 'background',
      fg: 'foreground',
      muted: 'mutedForeground',
      line2: 'input',
      hover: 'accent',
      accentFill: 'primary',
      onAccent: 'primaryForeground',
      ok: 'successForeground',
      warn: 'warningForeground',
      bad: 'errorForeground',
      badFill: 'error',
      info: 'infoForeground',
      focus: 'ring',
    };
    const color = embed('Color');
    for (const [role, token] of Object.entries(from))
      expect([role, tokens(color.get(role) ?? '')]).toEqual([role, [token]]);
    // a panel is T3's card over its canvas, and a group's outline (the kit draws one with `shadow`) is T3's border
    expect(tokens(color.get('panel') ?? '')).toEqual(['card', 'background']);
    expect(tokens(color.get('shadow') ?? '')).toEqual(['border']);
    expect(color.get('shadow')).toMatch(/^`0 0 0 1px /);
  });

  it('is solid, T3’s popover: the kit’s glass has no blur here', () => {
    const glassRoles = embed('Glass');
    expect(tokens(glassRoles.get('solid') ?? '')).toEqual(['popover']);
    expect([glassRoles.get('blur'), glassRoles.get('thickBlur')]).toEqual(["'0px',", "'0px',"]);
  });

  it('takes T3’s radius, its control radius and its type scale', () => {
    const radii = embed('Radius');
    expect(radii.get('sm')).toContain('T3.controlRadius');
    expect(radii.get('md')).toContain('T3.radius');
    expect(radii.get('pill')).toContain('999px');
    for (const value of [...embed('Type').values(), ...embed('Text').values()])
      expect(value).toMatch(/px\(\d+\)|T3\.scale/);
  });

  it('is T3’s density: a roomier step below its sm width, the desktop’s from it', () => {
    for (const [role, value] of embed('Size'))
      expect([role, value]).toEqual([role, expect.stringMatching(/default: px\(\d+\), \[SM\]: px\(\d+\)/)]);
  });

  it('is put on <html> as classes, over the hub’s own', () => {
    const before = new Set(document.documentElement.classList);
    applyEmbedTheme();
    const added = [...document.documentElement.classList].filter((name) => !before.has(name));
    expect(added.length).toBeGreaterThanOrEqual(7);
    document.documentElement.classList.remove(...added);
  });
});
