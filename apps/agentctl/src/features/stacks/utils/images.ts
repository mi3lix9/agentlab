// The agentlab images: built locally (agentlab/<name>:latest, or :runtime for those that hold no app code; never pulled)
// or pulled from the [images] registry. Every image builds with the repo root as its context, on the Bun the release
// names (.bun-version). Each built image is labelled with what it was built from (a hash of its input files and build
// arguments), so an update builds only the images its change reaches, and deploys only those. Building and pulling them
// is images.service.ts; this is what they are named, made of and labelled with.
import { splitImage } from '@agentlab/platform/releases';
import { SOURCE_LABEL } from '@agentlab/platform/storage/docker';
import type { Member } from '@agentlab/platform/workspace';
import type { Cluster } from '@/core/config.ts';
import { buildArgs as pinBuildArgs, type BuildPin } from './pins.ts';

export const IMAGE_NAMES = ['agent', 'gate', 'hub', 'companion', 'docket', 'channels'] as const;
export type ImageName = (typeof IMAGE_NAMES)[number];
export const DOCKERFILES: Record<ImageName, string> = {
  agent: 'image/Dockerfile',
  gate: 'apps/backend/docker/gate.Dockerfile',
  hub: 'apps/backend/docker/hub.Dockerfile',
  companion: 'apps/backend/docker/companion.Dockerfile',
  docket: 'apps/backend/docker/docket.Dockerfile',
  channels: 'apps/backend/docker/channels.Dockerfile',
};

// The images that hold only their runtime: their code is the current release, mounted into the container (release.ts).
// Their own tag, so the images from before that (agentlab/<name>:latest, code inside) stay on the host for a rollback
// to a release from before.
export const RUNTIME_ONLY: ReadonlySet<ImageName> = new Set(['agent', 'gate', 'hub', 'docket', 'channels']);

export function ref(cfg: Cluster, name: ImageName): string {
  if (cfg.images.registry) return `${cfg.images.registry}/agentlab-${name}:${cfg.images.tag || 'latest'}`;
  return `agentlab/${name}:${RUNTIME_ONLY.has(name) ? 'runtime' : 'latest'}`;
}

export function local(cfg: Cluster): boolean {
  return !cfg.images.registry;
}

// The images the cluster runs; an agent with its own `image` doesn't need ours. A companion talks through its person's
// channels service, so that runs wherever there is a channel or a companion.
export function needed(cfg: Cluster): ImageName[] {
  const agent: ImageName[] = cfg.agents.some((a) => !a.image) ? ['agent'] : [];
  const channels: ImageName[] = cfg.channels.length || cfg.companions.length ? ['channels'] : [];
  return [...agent, 'gate', 'hub', 'docket', ...(cfg.companions.length ? (['companion'] as const) : []), ...channels];
}

// Whether `image` is one agentlab builds on the host (agentlab/<name>, valkey too), never one to pull.
export function builtHere(image: string): boolean {
  return image.startsWith('agentlab/');
}

// The Valkey version an image of the stacks names (the dependency upgrade moves it); the agent image builds the same one.
export function valkeyVersionOf(image: string): string {
  return /:(\d+\.\d+\.\d+)/.exec(image)?.[1] ?? '';
}

// agentlab/valkey:<version>, the Valkey the agent image copies.
export function valkeyImageOf(version: string): string {
  return `agentlab/valkey:${version}`;
}

// The ISO week (2026-W49): the agent image's system packages (gh, Chrome, Docker, Debian's fixes) are fetched afresh
// once a week, since Docker's layer cache would otherwise keep the first build's forever.
export function refreshWeek(at = new Date()): string {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export const PREVIOUS_AGENT = 'agentlab/agent:previous';
export const BUILDS_LABEL = 'agentlab.builds';
// Coolify's nightly cleanup removes every tagged image no container runs unless it carries this label, which took
// images built for a deploy that had not started yet.
export const KEEP = ['--label', 'coolify.managed=true'];

// The build pins an image was built from, out of its label's text, or null for an image without them.
export function parseBuiltFrom(out: string): Record<string, string> | null {
  try {
    const got = JSON.parse(out.trim()) as unknown;
    return typeof got === 'object' && got !== null ? (got as Record<string, string>) : null;
  } catch {
    return null;
  }
}

export { SOURCE_LABEL };

// The workspace members an image runs (with every member they depend on); the companion image installs from the
// template instead, and the runtime-only images run none: their members are the release's.
export const RUNS: Record<ImageName, string[]> = {
  agent: [],
  gate: [],
  hub: [],
  docket: [],
  channels: [],
  companion: [],
};
// What else of the repo its Dockerfile copies.
const ALSO: Record<ImageName, string[]> = {
  agent: ['image'],
  gate: [],
  hub: [],
  docket: [],
  channels: [],
  companion: ['apps/backend/docker/companion-launcher.ts'],
};

// What the companion image installs from: the template's manifests and lock. Its code is the companion's checkout
// (template.ts merges the template into it and restarts it), so a change of code alone never rebuilds the image.
export const TEMPLATE = 'dist/companion-template';
export function templateInstall(packageFolders: string[]): string[] {
  return [
    `${TEMPLATE}/package.json`,
    `${TEMPLATE}/apps/backend/package.json`,
    `${TEMPLATE}/bun.lock`,
    `${TEMPLATE}/bunfig.toml`,
    ...packageFolders.map((d) => `${TEMPLATE}/packages/${d}/package.json`),
  ];
}
// Every workspace install reads these and each member's package.json.
const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// The member folders an image's code is made of: those it runs and every one they depend on, transitively (imports
// follow package.json, scripts/boundaries.ts).
export function memberDirsOf(members: Member[], runs: readonly string[]): string[] {
  const all = new Map(members.map((m) => [m.name, m]));
  const byDir = new Map([...all.values()].map((m) => [m.dir, m]));
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    const m = byDir.get(dir);
    if (!m || seen.has(dir)) return;
    seen.add(dir);
    for (const d of m.deps) visit(all.get(d)?.dir ?? '');
  };
  for (const dir of runs) visit(dir);
  return [...seen].sort();
}

// The repo paths an image is built from: its Dockerfile, .dockerignore, the workspace's install files and every
// member's package.json (bun install reads them all), its members' folders and what else its Dockerfile copies.
export function inputsOf(name: ImageName, members: Member[], templatePackages: string[]): string[] {
  const out = [DOCKERFILES[name], '.dockerignore', ...ALSO[name]];
  if (name === 'companion') out.push(...templateInstall(templatePackages));
  if (RUNS[name].length) {
    out.push(...WORKSPACE_FILES, ...memberDirsOf(members, RUNS[name]));
    for (const m of members) out.push(`${m.dir}/package.json`);
  }
  return [...new Set(out)].sort();
}

// {image: its id and source label} for those of `images` that are on the host, out of `docker image inspect`'s lines.
export function parseOnHost(out: string, images: readonly string[]): Map<string, { id: string; label: string }> {
  const found = new Map<string, { id: string; label: string }>();
  for (const line of out.split('\n')) {
    const [tags, id, label] = line.split('\t');
    if (id === undefined || label === undefined) continue; // Docker's complaint about an image that is not there
    for (const tag of (tags ?? '').split(' ')) if (images.includes(tag)) found.set(tag, { id, label: label.trim() });
  }
  return found;
}

// The agent commands among the files of their entry folder, by name: the image is rebuilt when one is added or removed,
// never when one changes.
export function commandNamesOf(files: string[]): string[] {
  return files
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => f.slice(0, -3))
    .toSorted();
}

// The build arguments an image builds with (the agent's name the Valkey image, built only when it builds).
export function buildArgsOf(
  name: ImageName,
  bunVersion: string,
  agent: { builds: Record<BuildPin, string>; valkey: string; refresh: string; commands: string[] } | undefined,
): string[] {
  const args = ['--build-arg', `BUN_VERSION=${bunVersion}`];
  if (name === 'agent' && agent) {
    args.push('--build-arg', `VALKEY_IMAGE=${agent.valkey}`, '--build-arg', `REFRESH=${agent.refresh}`);
    args.push('--build-arg', `COMMANDS=${agent.commands.join(' ')}`);
    for (const [k, v] of Object.entries(pinBuildArgs(agent.builds))) args.push('--build-arg', `${k}=${v}`);
    args.push('--label', `${BUILDS_LABEL}=${JSON.stringify(agent.builds)}`);
  }
  return args;
}

export const CODE_INDEX_IN_IMAGE = '/usr/local/bin/codebase-memory-mcp';

export const codeIndexVersionCommand = (image: string): string[] => [
  'docker',
  'run',
  '--rm',
  '--network',
  'none',
  '--entrypoint',
  CODE_INDEX_IN_IMAGE,
  image,
  '--version',
];

// Builds at once: Docker runs each one's own stages side by side already, and the host's memory has to hold them all.
export const BUILDS_AT_ONCE = 2;

// One image build's limit: the agent image from cold takes over runAsync's default 10 minutes on a busy host.
export const BUILD_TIMEOUT_S = 3600;

// [step, of] from a line of `docker build --progress=plain` that starts a Dockerfile step ("#57 [stage-5 31/31] RUN ..."),
// else null.
export function buildStep(line: string): [number, number] | null {
  const m = /^#\d+ \[[^\]]*?(\d+)\/(\d+)\]/.exec(line);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export const DOCKER_SOCKET = '/var/run/docker.sock';

// Docker's pull stream summed over its layers: the bytes downloaded of the bytes to download, and its error if any.
export class PullProgress {
  private readonly layers = new Map<string, [number, number]>();
  error = '';

  add(event: unknown): void {
    if (typeof event !== 'object' || event === null) return;
    const e = event as {
      status?: string;
      id?: string;
      error?: string;
      progressDetail?: { current?: number; total?: number };
    };
    if (e.error) this.error = e.error;
    if (!e.id) return;
    const at = this.layers.get(e.id);
    if (e.status === 'Downloading' && e.progressDetail?.total) {
      this.layers.set(e.id, [e.progressDetail.current ?? 0, e.progressDetail.total]);
    } else if (at && (e.status === 'Download complete' || e.status === 'Pull complete')) at[0] = at[1];
  }

  get done(): number {
    return [...this.layers.values()].reduce((n, [d]) => n + d, 0);
  }

  get total(): number {
    return [...this.layers.values()].reduce((n, [, t]) => n + t, 0);
  }
}

// name:tag (or name@digest) as the Engine API takes it.
export function splitRef(image: string): [string, string] {
  const { named, name, tag, digest } = splitImage(image);
  return digest ? [named, digest] : [name, tag || 'latest'];
}

// Whether a pull's error is a registry wanting a login (the CLI holds those), which goes through `docker pull`.
export function needsLogin(error: string): boolean {
  return /unauthorized|denied|authentication required/i.test(error);
}
