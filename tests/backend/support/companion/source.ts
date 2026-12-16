// The companion's own source, for the tests that read it: the backend files its entry reaches, named as they were
// when the companion was an app of its own (companion/chat/slack.ts is chat/slack.ts, entry/companion.ts is main.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importGraph } from '#packages/platform/src/imports.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
const SRC = 'apps/backend/src';
const OWN = 'companion/';
// The channels, companions and chats features' files for the other targets (their indexes re-export them, the companion never
// calls them).
const OTHER_TARGETS = [
  'client.ts',
  'settings.client.ts',
  'mcp.ts',
  'cli.ts',
  'utils/screens.ts',
  'utils/command.ts',
  'utils/channel-tools.ts',
  'utils/reads.ts',
  'utils/server.ts',
  'utils/setup.ts',
].map((f) => `${SRC}/features/channels/${f}`);
const COMPANIONS_OTHER = [
  'asks.client.ts',
  'cli.ts',
  'hub.service.ts',
  'reader.repository.ts',
  'records.client.ts',
  'requests.service.ts',
  'view.repository.ts',
  'view.service.ts',
  'utils/command.ts',
  'utils/companion-command.ts',
  'utils/companion-db.ts',
  'utils/live.ts',
  'utils/log.ts',
  'utils/records.ts',
  'utils/requests.ts',
  'utils/screens.ts',
  'utils/view.ts',
].map((f) => `${SRC}/features/companions/${f}`);
const CHATS_OTHER = [
  'schema.ts',
  'repository.ts',
  'service.ts',
  'activity.service.ts',
  'runtime.service.ts',
  'runtime.controller.ts',
  'bridge.controller.ts',
  'bridge.service.ts',
  'triage.service.ts',
  'utils/answer.ts',
  'utils/bridge.ts',
  'utils/chats.ts',
  'utils/pause.ts',
  'utils/pending.ts',
  'utils/triage.ts',
].map((f) => `${SRC}/features/chats/${f}`);

// The watches feature's files for the agent's Accounts and its `watch` command: the companion only has the `watch <PR>`
// chat command (utils/chat-command.ts).
const WATCHES_OTHER = [
  'chats.client.ts',
  'cli.ts',
  'folder.service.ts',
  'host.service.ts',
  'jobs.ts',
  'mcp.client.ts',
  'owner.client.ts',
  'controller.ts',
  'service.ts',
  'repository.ts',
  'schema.ts',
  'claim.machine.ts',
  'fix.machine.ts',
  'signin.machine.ts',
  'watch.machine.ts',
  'utils/approval.ts',
  'utils/cadence.ts',
  'utils/chats.ts',
  'utils/claims.ts',
  'utils/command.ts',
  'utils/engine.ts',
  'utils/mcp-pool.ts',
  'utils/prompts.ts',
  'utils/read.ts',
  'utils/release.ts',
  'utils/spec.ts',
  'utils/store.ts',
  'utils/view.ts',
  'utils/watch-jobs.ts',
].map((f) => `${SRC}/features/watches/${f}`);

// The host's features (alerts, stacks, storage, deploys, jobs): their files serve the host and the hub; the companion
// has only the `jobs` chat commands (the companions feature's utils/job-commands.ts).
const HOST_FEATURES = ['alerts', 'deploys', 'jobs', 'stacks', 'storage'];
const HOST_OTHER = HOST_FEATURES.flatMap((f) =>
  readdirSync(join(REPO, SRC, 'features', f), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) =>
      join(e.parentPath, e.name)
        .slice(REPO.length + 1)
        .replaceAll('\\', '/'),
    ),
);

// The clients of the hub, the agent's Accounts and Docket: the feature indexes the companion imports re-export them, the
// companion never calls them (its own calls to the agent are chats/utils/bridge-client.ts).
const HUB_CLIENTS = [
  'core/host-client.ts',
  'features/agents/client.ts',
  'features/inbox/docket.client.ts',
  'features/runs/utils/services.ts',
].map((f) => `${SRC}/${f}`);

// The names of the companion's source files, sorted.
export function companionFiles(): string[] {
  return importGraph(REPO)
    .reach(
      [`${SRC}/entry/companion.ts`],
      [...OTHER_TARGETS, ...COMPANIONS_OTHER, ...CHATS_OTHER, ...WATCHES_OTHER, ...HOST_OTHER, ...HUB_CLIENTS],
    )
    .filter((f) => f.startsWith(`${SRC}/`) && f.endsWith('.ts'))
    .map((f) => f.slice(SRC.length + 1))
    .map((n) => (n === 'entry/companion.ts' ? 'main.ts' : n.startsWith(OWN) ? n.slice(OWN.length) : n))
    .sort();
}

// A source file by the name companionFiles gives it.
export function companionSource(name: string): string {
  const shared = ['features/', 'core/', 'entry/'].some((folder) => name.startsWith(folder));
  const path = name === 'main.ts' ? 'entry/companion.ts' : shared ? name : `${OWN}${name}`;
  return readFileSync(join(REPO, SRC, path), 'utf8');
}
