// The plan `qa-browser shots` reads (qa-shots.ts), and the picture sheets it draws from the shots.
type Step = [action: 'click' | 'fill' | 'press' | 'wait' | 'goto', target: string, value?: string];
export interface PagePlan {
  path: string;
  ready?: string;
  steps?: Step[];
  focus?: string;
  check?: string;
}
interface Login {
  url: string;
  data: unknown;
  headers?: Record<string, string>;
}
export interface Variant {
  storage?: Record<string, string>;
  login?: Login;
}
export interface Plan {
  apps?: Record<string, string>;
  pages?: Record<string, PagePlan | string>;
  widths?: number[];
  height?: number;
  variants?: Record<string, Variant>;
  login?: Login;
  block?: string[];
  dismiss?: string[];
  ignore?: string[];
  check?: string;
  out?: string;
}
export interface Shot {
  page: string;
  app: string;
  variant: string;
  width: number;
  file: string;
  problems: string[];
  check?: unknown;
}
interface Settled {
  apps: [string, string][];
  variants: [string, Variant][];
  widths: number[];
  pages: [string, PagePlan][];
}

export const HELP = `usage: qa-browser shots <plan.json>
{
  "apps": { "head": "http://localhost:4003", "base": "http://localhost:4004" },
  "login": { "url": "http://localhost:4002/api/sign-in", "data": { "email": "a@example.com", "password": "..." } },
  "block": ["example.com", "sentry.io"],              hosts (and all below them) never to reach
  "dismiss": ["button:has-text('Not now')"],          clicked away whenever it shows
  "ignore": ["Sentry Logger"],                          console errors that contain it are not reported
  "variants": { "en": { "storage": { "locale": "en" } }, "ar": { "storage": { "locale": "ar" } } },
                                                      localStorage per variant; one may have a "login" of its own
  "widths": [1440, 390, 320],
  "pages": {
    "project": "/projects/3",
    "filters": { "path": "/projects/3", "ready": "main h1", "steps": [["click", "text=Filters"], ["wait", "role=menu"]],
                 "focus": "section.card", "check": "document.querySelectorAll('.card').length === 3 ? '' : 'not 3 cards'" }
  },
  "check": "JS run in every shot: returns what is wrong, or nothing",
  "out": "shots"
}
steps: click | fill (selector, text) | press (selector, key) | wait (selector) | goto (path). Selectors are Playwright's.
Every shot is also checked for sideways scrolling, console errors, uncaught errors and failed requests.`;

// The plan with its defaults, or what is wrong with it.
export function settle(plan: Plan): Settled {
  const apps = Object.entries(plan.apps ?? {});
  const pages = Object.entries(plan.pages ?? {}).map(([name, p]): [string, PagePlan] => [
    name,
    typeof p === 'string' ? { path: p } : p,
  ]);
  if (!apps.length || !pages.length) throw new Error('a plan needs "apps" and "pages"');
  const bad = [...apps, ...pages, ...Object.entries(plan.variants ?? {})].find(([name]) => !/^[\w.-]+$/.test(name));
  if (bad) throw new Error(`"${bad[0]}": names become file names, use letters, digits, dots and dashes`);
  const variants = Object.entries(plan.variants ?? { default: {} });
  return { apps, pages, variants, widths: [...(plan.widths ?? [1440, 390, 320])].sort((a, b) => b - a) };
}

// `*://host/*` and `*://*.host/*` for each host.
export const blocked = (hosts: string[]): string[] => hosts.flatMap((h) => [`*://${h}/*`, `*://*.${h}/*`]);

export const SHEET_WIDTH = 1560;
const ROWS = 2;

// The sheets of one page: a row per variant, the app copies side by side at each width, two rows to a sheet so that text
// stays readable.
export function sheets(shots: Shot[], picture: (file: string) => string): string[] {
  const rows = Map.groupBy(shots, (s) => s.variant);
  const widest = Math.max(...[...rows.values()].map((r) => r.reduce((n, s) => n + s.width, 0)));
  const longest = Math.max(...[...rows.values()].map((r) => r.length));
  const scale = Math.min(1, (SHEET_WIDTH - longest * 10) / widest);
  const cell = (s: Shot): string =>
    `<figure style="width:${Math.floor(s.width * scale)}px"><figcaption${s.problems.length ? ' class="bad"' : ''}>${s.app} ${s.variant} ${s.width}</figcaption><img src="${picture(s.file)}"></figure>`;
  const html = [...rows.values()].map(
    (r) =>
      `<div>${r
        .toSorted((a, b) => b.width - a.width || a.app.localeCompare(b.app))
        .map(cell)
        .join('')}</div>`,
  );
  const style =
    'body{margin:0;background:#888;font:14px sans-serif}div{display:flex;gap:10px;margin-bottom:12px}figure{margin:0;max-height:820px;overflow:hidden}figcaption{background:#222;color:#fff;padding:2px 6px}.bad{background:#c00}img{width:100%;display:block}';
  return Array.from(
    { length: Math.ceil(html.length / ROWS) },
    (_, i) => `<style>${style}</style>${html.slice(i * ROWS, (i + 1) * ROWS).join('')}`,
  );
}

export interface Picture {
  file: string;
  title: string;
  bad: boolean;
}
const TILES = 12;

// The sheets of `qa-browser check`: twelve pictures each under their titles, in the order of the checks.
export function grids(pictures: Picture[], picture: (file: string) => string): string[] {
  const style =
    'body{margin:0;background:#888;font:13px sans-serif;display:flex;flex-wrap:wrap;gap:8px}figure{margin:0;width:calc(25% - 6px)}figcaption{background:#222;color:#fff;padding:2px 6px}.bad{background:#c00}img{max-width:100%;max-height:620px;display:block}';
  const safe = (t: string): string => t.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const html = pictures.map(
    (p) =>
      `<figure><figcaption${p.bad ? ' class="bad"' : ''}>${safe(p.title)}</figcaption><img src="${picture(p.file)}"></figure>`,
  );
  return Array.from(
    { length: Math.ceil(html.length / TILES) },
    (_, i) => `<style>${style}</style>${html.slice(i * TILES, (i + 1) * TILES).join('')}`,
  );
}
