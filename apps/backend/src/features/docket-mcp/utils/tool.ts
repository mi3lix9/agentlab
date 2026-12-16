// What a Docket MCP tool is, and the grants that turn tools on. A person turns tools on by grant (the Tool names their
// hub shows); each MCP tool says which grants list it, and none does more than its grant did. Merging, archiving,
// deleting, stopping a run and the owner's decisions are never tools.
import { READ_TOOLS, TOOLS, type Tool } from '@agentlab/core/docket-model';
import type { Effect } from 'effect';
import type { z } from 'zod';
import type { AgentWho } from '@/features/boards/index.ts';
import type { Args } from './args.ts';

export interface Def {
  title: string;
  description: string;
  needs: readonly Tool[]; // listed for a chat with any of these grants
  input: z.ZodObject;
  // its answer; a refusal is a tagged error it fails with (utils/refusal.ts)
  run: (who: AgentWho, args: Args, grants: ReadonlySet<Tool>) => Effect.Effect<unknown, unknown>;
}

// What each grant turns on, for the person choosing on the hub.
const GRANTS: Record<Tool, { title: string; description: string }> = {
  search_issues: {
    title: 'Find issues',
    description: 'List and filter issues, and their own (list_issues, list_my_issues).',
  },
  get_issue: {
    title: 'Read issues',
    description:
      'An issue whole: relations, sub-issues, links, its run, comments and history (get_issue, list_comments, get_issue_history, get_branch_name).',
  },
  board_info: {
    title: 'Board info',
    description:
      'Boards, statuses, labels, projects, cycles and members (list_boards, list_statuses, list_labels, list_projects, list_cycles, list_members).',
  },
  create_issue: { title: 'Create issues', description: 'New issues on its boards (create_issue).' },
  update_issue: {
    title: 'Edit issues',
    description: 'Change an issue’s fields and links (update_issue, add_link, remove_link).',
  },
  move_issue: {
    title: 'Move issues',
    description: 'Change an issue’s status, or move it to another board (update_issue’s status, move_to_board).',
  },
  comment: {
    title: 'Comment',
    description: 'Comment and reply in threads, and resolve them (create_comment, resolve_thread).',
  },
  react: { title: 'React', description: 'React to comments (react).' },
  link_issues: {
    title: 'Relate issues',
    description: 'Blocks, blocked by, related, duplicates (add_relation, remove_relation).',
  },
  create_sub_issue: { title: 'Create sub-issues', description: 'New issues under another (create_sub_issue).' },
  start_work: {
    title: 'Start work',
    description: 'Take an open, unblocked issue and put it in Ready for the pipeline (start_work).',
  },
};

export function grantsSay(tool: Tool): string {
  return `that is not one of your Docket tools (${tool}): its owner has not turned it on for this chat`;
}

// Whether a chat with these grants gets this tool.
export function granted(def: Def, grants: ReadonlySet<Tool>): boolean {
  return def.needs.some((g) => grants.has(g));
}

export function writes(def: Def): boolean {
  return def.needs.some((g) => !(READ_TOOLS as readonly string[]).includes(g));
}

export function catalogue() {
  return TOOLS.map((name) => ({
    name,
    title: GRANTS[name].title,
    description: GRANTS[name].description,
    writes: !(READ_TOOLS as readonly string[]).includes(name),
  }));
}
