// Each agent's companions as Docket knows them (handle, name, tools, bot), the tools of the agent's own chats and the
// repositories in its workspace: the agent sends them over its link on connect and on every change. Their role, prompt
// and model stay on the agent.
import { TOOLS, type Tool } from '@agentlab/core/docket-model';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import { Effect, Context, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { CompanionsViewRepository } from './view.repository.ts';

export interface CompanionInput {
  handle: string;
  displayName: string;
  tools: Tool[];
  bot: string;
}

export interface CompanionView {
  agent: string;
  handle: string;
  name: string;
  tools: Tool[];
  bot: string;
}

export interface CompanionViewApi {
  setCompanions(agent: string, own: Tool[], list: CompanionInput[], repos?: WorkspaceRepo[]): void;
  // a chat's tools: its companion's (a removed one gets none), or the agent's own chats' set (the read tools until sent)
  toolsOf(agent: string, companion?: string): Tool[];
  companionsOf(agents: string[]): CompanionView[];
  reposOf(agents: string[]): { agent: string; folder: string; github: string }[]; // by folder
  agentSets(agents: string[]): { agent: string; own: Tool[]; linked: boolean }[];
}

const ordered = (tools: readonly Tool[]): Tool[] => TOOLS.filter((t) => tools.includes(t));
const READ_ONLY: Tool[] = ['search_issues', 'get_issue', 'board_info'];

export class CompanionsViewService extends Context.Service<CompanionsViewService, CompanionViewApi>()(
  'agentlab/companions/CompanionsViewService',
  {
    make: Effect.gen(function* view() {
      const { now } = yield* DocketBase;
      const repo = yield* CompanionsViewRepository;
      return {
        setCompanions: (agent, own, list, repos = []) => {
          const rows = list.map((c) => ({
            agent,
            handle: c.handle,
            name: c.displayName,
            tools: ordered(c.tools),
            bot: c.bot,
          }));
          repo.replace({ id: agent, own: ordered(own), repos, linked: now() }, rows);
        },
        toolsOf: (agent, companion) =>
          companion ? (repo.companion(agent, companion)?.tools ?? []) : (repo.agent(agent)?.own ?? READ_ONLY),
        companionsOf: (ids) =>
          repo
            .companionsOf(ids)
            .map((c) => ({ agent: c.agent, handle: c.handle, name: c.name, tools: c.tools, bot: c.bot }))
            .sort((a, b) => a.agent.localeCompare(b.agent) || a.handle.localeCompare(b.handle)),
        reposOf: (ids) =>
          repo
            .agents(ids)
            .flatMap((row) => row.repos.map((r) => ({ agent: row.id, folder: r.folder, github: r.github })))
            .sort((a, b) => a.folder.localeCompare(b.folder) || a.agent.localeCompare(b.agent)),
        agentSets: (ids) =>
          ids.map((id) => {
            const row = repo.agent(id);
            return { agent: id, own: row?.own ?? [], linked: row !== undefined };
          }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(CompanionsViewRepository.layer));
}
