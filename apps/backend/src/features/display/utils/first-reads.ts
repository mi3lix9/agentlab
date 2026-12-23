// The answers a page asks for as it opens (the web app's own GET paths), which the hub sends inside the page: it draws
// with them on its first round trip. One left out here, or not ready in time, the page asks for itself.
const SHELL = ['/api/nav', '/api/overview', '/api/now', '/api/t3-apps', '/api/docket/boards'] as const;

const PAGES: readonly (readonly [RegExp, (name: string) => readonly string[]])[] = [
  [/^\/(?:agents|companions)$/, () => ['/api/agents']],
  [
    /^\/agents\/([\w-]+)$/,
    (a) => ['', '/models', '/devices', '/nudges', '/paused', '/failed', '/watches'].map((p) => `/api/agents/${a}${p}`),
  ],
  [/^\/agents\/([\w-]+)\/accounts$/, (a) => [`/api/agents/${a}`, `/api/agents/${a}/accounts`]],
  [/^\/agents\/([\w-]+)\/models$/, (a) => [`/api/agents/${a}/models`, `/api/agents/${a}/keepalive`]],
  [/^\/companions\/([\w-]+)(?:\/|$)/, (c) => [`/api/companions/${c}`]],
  [/^\/(channels|activity|manage|services|storage|cleanup|jobs|notifications|display)$/, (p) => [`/api/${p}`]],
  [/^\/people$/, () => ['/api/people', '/api/channels']],
  [/^\/config$/, () => ['/api/configs']],
];

export function firstReads(path: string): string[] {
  const at = path.replace(/\/+$/, '');
  const own = PAGES.flatMap(([page, reads]) => {
    const m = page.exec(at);
    return m ? reads(m[1] ?? '') : [];
  });
  return [...SHELL, ...own];
}
