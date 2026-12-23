import type { Plugin } from 'vite-plus';

// T3's web app starts with about 140 small files in several rounds, which its own server hides on the same machine. The
// desktop reads a custom frontend over the network, signed and never cached, at most five files at a time, so every
// round costs. Here everything the first screen runs is one chunk, which index.html asks for with its first script.
const CHUNK = 'startup';
const ROOTS = [
  /\/src\/main\.tsx$/,
  /\/src\/routes\/_chat\.tsx\?tsr-split=component/,
  /\/src\/routes\/_chat\.index\.tsx\?tsr-split=component/,
];
const BOOT = /\/src\/bootstrap\.ts$/;
const OTHER_PAGE = /\/src\/epubPreviewMain\.tsx$/;

interface Graph {
  getModuleInfo(id: string): { readonly importedIds: readonly string[] } | null;
}

export const agentlabStartupGroup = () => {
  let chunks: Map<string, string> | undefined;
  let ids: readonly string[] = [];

  const reach = (graph: Graph, from: readonly string[], without: ReadonlySet<string>): Set<string> => {
    const found = new Set<string>();
    const next = [...from];
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (found.has(id) || without.has(id)) continue;
      found.add(id);
      next.push(...(graph.getModuleInfo(id)?.importedIds ?? []));
    }
    return found;
  };

  const plugin: Plugin = {
    name: 'agentlab:startup',
    apply: 'build',
    buildEnd() {
      ids = [...this.getModuleIds()];
      chunks = undefined;
    },
    transformIndexHtml: {
      order: 'post',
      handler: (_html, { bundle, filename }) => {
        if (!bundle || !filename.endsWith('/index.html')) return [];
        const made = Object.values(bundle).filter((file) => file.fileName.startsWith(`assets/${CHUNK}`));
        if (!made.some((file) => file.type === 'chunk')) throw new Error(`the build made no ${CHUNK} chunk`);
        return made.map((file) => ({
          tag: 'link',
          attrs: {
            ...(file.type === 'chunk' ? { rel: 'modulepreload' } : { rel: 'preload', as: 'style' }),
            crossorigin: true,
            href: `/${file.fileName}`,
          },
          injectTo: 'head',
        }));
      },
    },
  };

  // Each module's chunk. index.html's own script stays small and apart: it says so when the rest does not load. What the
  // book preview's page runs too (React, the kit) is a chunk of its own, so that page never loads the app.
  const divide = (graph: Graph): Map<string, string> => {
    const of = (roots: readonly RegExp[], without: ReadonlySet<string>) =>
      reach(
        graph,
        ids.filter((id) => roots.some((root) => root.test(id))),
        without,
      );
    const boot = of([BOOT], new Set());
    const other = of([OTHER_PAGE], boot);
    return new Map([...of(ROOTS, boot)].map((id) => [id, other.has(id) ? `${CHUNK}-base` : CHUNK]));
  };
  const group = {
    debugName: CHUNK,
    includeDependenciesRecursively: false, // `divide` says where every dependency goes
    name: (id: string, graph: Graph): string | null => (chunks ??= divide(graph)).get(id) ?? null,
  };
  return { plugin, group };
};
