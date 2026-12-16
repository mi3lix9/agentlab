// What the calling agent may see: the boards its owner gave it, the issues on them and the issues assigned to it.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import {
  assignedTo,
  BoardsAccessService,
  BoardsService,
  type AgentWho,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type Level,
} from '@/features/boards/index.ts';
import { issues, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { McpRefused } from './errors.ts';
import { str, type Args } from './utils/args.ts';
import type { Out } from './utils/view.ts';

interface Known {
  board: BoardRow;
  level: Level;
  whole: boolean;
}

export class DocketMcpScopeService extends Context.Service<
  DocketMcpScopeService,
  {
    // An issue the agent may see: on a board it was given, or assigned to it.
    readonly issueOf: (
      who: AgentWho,
      args: Args,
      key?: string,
      needed?: Level,
    ) => Effect.Effect<{ issue: IssueRow; board: BoardRow }, McpRefused | BoardForbidden>;
    // The issues the agent sees: every issue of its boards, and those assigned to it anywhere.
    readonly visible: (who: AgentWho) => Effect.Effect<IssueRow[], BoardNotFound>;
    // The boards the agent knows: those it was given, and those of issues assigned to it (as far as those go).
    readonly knownBoards: (who: AgentWho) => Effect.Effect<Known[], BoardNotFound>;
    readonly boardsArg: (who: AgentWho, args: Args) => Effect.Effect<BoardRow[], McpRefused | BoardNotFound>;
    // Per board, or the one board's list itself when one was asked for.
    readonly perBoard: (
      who: AgentWho,
      args: Args,
      key: string,
      list: (b: BoardRow) => Effect.Effect<unknown[]>,
    ) => Effect.Effect<Out, McpRefused | BoardNotFound>;
    // The board an agent adds an issue to: the one it works on, or the one it names.
    readonly workBoard: (who: AgentWho, ref: string) => Effect.Effect<BoardRow, McpRefused | BoardNotFound>;
  }
>()('agentlab/docket-mcp/DocketMcpScopeService') {
  static readonly make = Effect.gen(function* make() {
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const allIssues = yield* IssuesService;

    const issueOf = (who: AgentWho, args: Args, key = 'issue', needed: Level = 'read') =>
      Effect.gen(function* issueOf() {
        const ref = str(args, key);
        if (!ref) return yield* new McpRefused({ message: `Say which issue (${key}).` });
        const notSeen = () => new McpRefused({ message: `No issue ${ref} that you can see.` });
        return yield* allIssues
          .issueFor(who, ref, needed)
          .pipe(Effect.catchTags({ IssueNotFound: notSeen, BoardNotFound: notSeen }));
      });

    const visible = (who: AgentWho) =>
      Effect.gen(function* visible() {
        const ids = new Set((yield* boards.agentBoards(who.agent)).map((b) => b.board.id));
        const out: IssueRow[] = [];
        for (const i of yield* allIssues.where(eq(issues.archived, false))) {
          if (ids.has(i.board)) out.push(i);
          else if (assignedTo(i, who.agent) && (yield* access.issueLevel(who, i, yield* access.boardOf(i))))
            out.push(i);
        }
        return out;
      });

    const knownBoards = (who: AgentWho) =>
      Effect.gen(function* knownBoards() {
        const out: Known[] = (yield* boards.agentBoards(who.agent)).map((b) => ({ ...b, whole: true }));
        for (const i of yield* visible(who)) {
          const board = yield* access.boardOf(i);
          const level = yield* access.issueLevel(who, i, board);
          const known = out.find((b) => b.board.id === i.board);
          if (known) {
            // an issue assigned to it can give it more than its grant on a board it was given
            if (level === 'work' && assignedTo(i, who.agent)) known.level = 'work';
          } else if (level) out.push({ board, level, whole: false });
        }
        return out;
      });

    const boardsArg = (who: AgentWho, args: Args) =>
      Effect.gen(function* boardsArg() {
        const known = yield* knownBoards(who);
        const ref = str(args, 'board');
        if (!ref) return known.map((b) => b.board);
        const board = yield* boards.find(ref);
        const found = known.find((b) => b.board.id === board?.id);
        if (!found)
          return yield* new McpRefused({ message: `No board ${ref} that you can see: list_boards lists yours.` });
        return [found.board];
      });

    return {
      issueOf,
      visible,
      knownBoards,
      boardsArg,
      perBoard: (who, args, key, list) =>
        Effect.gen(function* perBoard() {
          const picked = yield* boardsArg(who, args);
          if (str(args, 'board') && picked[0]) return { board: picked[0].key, [key]: yield* list(picked[0]) };
          const each: Out[] = [];
          for (const b of picked) each.push({ board: b.key, [key]: yield* list(b) });
          return { boards: each };
        }),
      workBoard: (who, ref) =>
        Effect.gen(function* workBoard() {
          const mine = (yield* knownBoards(who)).filter((b) => b.level === 'work');
          if (ref) {
            const board = yield* boards.find(ref);
            const found = mine.find((b) => b.board.id === board?.id);
            if (!found) {
              return yield* new McpRefused({
                message: `You can't add issues to ${ref}: list_boards lists your boards.`,
              });
            }
            return found.board;
          }
          if (mine.length !== 1) {
            return yield* new McpRefused({
              message: mine.length
                ? 'Say which board (its key): list_boards lists them.'
                : 'No board to add issues to: your owner gives you one in Docket under the board’s Settings, Members, “Your agents here” (set Work), or assigns you an issue on a board where they can work.',
            });
          }
          return mine[0]?.board as BoardRow;
        }),
    } satisfies DocketMcpScopeService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
