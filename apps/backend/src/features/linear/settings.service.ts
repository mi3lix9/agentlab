// A board's connection to Linear: its key, its settings, its import and the statuses it takes from the team.
import type { BoardKind } from '@agentlab/core/docket-model';
import type { JobView } from '@agentlab/core/jobs';
import { Context, Effect, Layer } from 'effect';
import { DocketJobs } from '@/core/docket-jobs.ts';
import {
  BoardsAccessService,
  BoardsEditService,
  BoardsService,
  LINEAR_OFF,
  type BoardRow,
  type LinearPerson,
  type PersonWho,
} from '@/features/boards/index.ts';
import { LinearBoardService } from './board.service.ts';
import { LinearNotFound, LinearRefused } from './errors.ts';
import { LinearKeysService } from './keys.service.ts';
import { LinearClient } from './linear.client.ts';
import type { LinearRefusal } from './utils/failures.ts';
import { keyCandidate, statusPlan } from './utils/settings.ts';
import type { LinearApi, LinearTeam } from './utils/types.ts';

export interface LinearSettingsApi {
  // the owner's key: checked against Linear, then kept ('' removes it and turns the sync off)
  readonly setKey: (who: PersonWho, ref: string, key: string) => Effect.Effect<string, LinearRefusal>;
  readonly setSettings: (
    who: PersonWho,
    ref: string,
    v: { on: boolean; team: string; label: string; comments: boolean },
  ) => Effect.Effect<string, LinearRefusal>;
  // the board's statuses follow the team's workflow, and every issue is read again so each is in its state
  readonly followWorkflow: (who: PersonWho, ref: string) => Effect.Effect<string, LinearRefusal>;
  readonly resync: (who: PersonWho, ref: string) => Effect.Effect<void, LinearRefusal>;
  // the import's job as it goes, for the person who started it
  readonly importJob: (who: PersonWho, id: string) => Effect.Effect<JobView, LinearRefusal>;
  // the teams a key not kept yet sees, with their issue counts; refused in plain words
  readonly teamsFor: (key: string) => Effect.Effect<LinearTeam[], LinearRefusal>;
  // a new board from a Linear team, made as the per-board settings would: the key kept, sync on, the team's workflow
  // as its statuses. The first pull (the whole team) is a job, whose progress the importer follows.
  readonly importBoard: (
    who: PersonWho,
    v: { key: string; team: string; kind: BoardKind; name: string },
  ) => Effect.Effect<{ board: BoardRow; job: string }, LinearRefusal>;
}

export class LinearSettingsService extends Context.Service<LinearSettingsService, LinearSettingsApi>()(
  'agentlab/linear/LinearSettingsService',
) {
  static readonly make = Effect.gen(function* make() {
    const jobs = yield* DocketJobs;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const edit = yield* BoardsEditService;
    const keys = yield* LinearKeysService;
    const client = yield* LinearClient;
    const linear = yield* LinearBoardService;

    const schedule = (board: string, on: boolean) => Effect.orDie(jobs.linearSchedule(board, on));

    const setKey: LinearSettingsApi['setKey'] = (who, ref, key) =>
      Effect.gen(function* setKey() {
        const board = yield* access.boardFor(who, ref, 'owner');
        if (!key) {
          yield* keys.dropKey(board.id);
          yield* boards.saveLinear(board, LINEAR_OFF);
          yield* schedule(board.id, false);
          return 'Linear key removed; the board stays as it is.';
        }
        const api = client.api(key);
        const teams = yield* api
          .teams()
          .pipe(
            Effect.mapError(
              (error) => new LinearRefused({ message: `Linear did not take that key: ${error.detail.slice(0, 200)}` }),
            ),
          );
        // whose key it is in Linear (their name is their name here too); asked again on the next sync when it fails
        const me: LinearPerson | null = yield* api.viewer().pipe(Effect.orElseSucceed(() => null));
        yield* keys.saveKey(board.id, key);
        yield* boards.saveLinear(board, {
          ...board.linear,
          state: board.linear.on ? board.linear.state : 'setup',
          teams: teams.map(({ id, key: teamKey, name }) => ({ id, key: teamKey, name })),
          note: '',
          by: who.email,
          me,
        });
        return teams.length ? 'Linear connected: pick a team.' : 'Linear connected, but the key sees no team.';
      });

    const setSettings: LinearSettingsApi['setSettings'] = (who, ref, v) =>
      Effect.gen(function* setSettings() {
        const board = yield* access.boardFor(who, ref, 'owner');
        if (!v.on) {
          yield* boards.saveLinear(board, { ...board.linear, on: false, state: 'off' });
          yield* schedule(board.id, false);
          return 'Linear sync is off; the board stays as it is.';
        }
        if (!(yield* keys.hasKey(board.id))) return yield* new LinearRefused({ message: 'Paste a Linear key first.' });
        const team = board.linear.teams.find((t) => t.id === v.team || t.key === v.team);
        if (!team) return yield* new LinearRefused({ message: 'Pick one of the key’s teams.' });
        const moved = team.id !== board.linear.team;
        yield* boards.saveLinear(board, {
          ...board.linear,
          on: true,
          team: team.id,
          label: v.label.trim(),
          comments: v.comments,
          state: 'ok',
          note: '',
          ...(moved ? { cursor: 0, at: 0 } : {}),
        });
        yield* schedule(board.id, true);
        return `Syncing with ${team.name}.`;
      });

    const teamsFor: LinearSettingsApi['teamsFor'] = (key) =>
      Effect.gen(function* teamsFor() {
        const teams = yield* client
          .api(key)
          .teams()
          .pipe(Effect.mapError((error) => new LinearRefused({ message: error.message })));
        if (!teams.length) {
          return yield* new LinearRefused({
            message: 'That key sees no Linear team. Make the key as a member of the team.',
          });
        }
        return teams;
      });

    // The board's statuses become the team's workflow: each Linear state a status, each role on the first state of its
    // type (review on the second started one; a Review status of its own when the team has only one).
    const importStates = (who: PersonWho, ref: string) =>
      Effect.gen(function* importStates() {
        const board = yield* access.boardFor(who, ref, 'owner');
        if (!board.linear.team) return yield* new LinearRefused({ message: 'Pick a Linear team first.' });
        const api: LinearApi = yield* linear.apiFor(board);
        const { states } = yield* api.states(board.linear.team);
        const current = yield* boards.statuses(board.id);
        const rows = statusPlan(states).map((r) => ({
          ...r,
          id: current.find((c) => c.linear && c.linear === r.linear)?.id,
        }));
        yield* edit.setStatuses(who, board.id, rows);
        return 'Statuses now follow the Linear team’s workflow.';
      });

    // A board's key from the team's (ENG, else ENG2…).
    const freeKey = (team: string) =>
      Effect.gen(function* freeKey() {
        for (let n = 1; ; n++) {
          const key = keyCandidate(team, n);
          if (!(yield* boards.find(key))) return key;
        }
      });

    return {
      setKey,
      setSettings,
      teamsFor,
      followWorkflow: (who, ref) =>
        Effect.gen(function* followWorkflow() {
          const message = yield* importStates(who, ref);
          const board = yield* access.boardFor(who, ref, 'owner');
          yield* Effect.orDie(jobs.linearRepair(board.id));
          return message;
        }),
      resync: (who, ref) =>
        Effect.gen(function* resync() {
          const board = yield* access.boardFor(who, ref, 'owner');
          if (!board.linear.on) return yield* new LinearRefused({ message: 'Turn the Linear sync on first.' });
          yield* Effect.orDie(jobs.linearRepair(board.id));
        }),
      importJob: (who, id) =>
        Effect.gen(function* importJob() {
          const job = yield* Effect.orDie(jobs.find(id));
          if (job?.view.name !== 'linear-import' || job.person !== who.email) {
            return yield* new LinearNotFound({ message: 'No such import.' });
          }
          return job.view;
        }),
      importBoard: (who, v) =>
        Effect.gen(function* importBoard() {
          const team = (yield* teamsFor(v.key)).find((t) => t.id === v.team || t.key === v.team);
          if (!team) {
            return yield* new LinearRefused({ message: 'That key does not see this team any more: pick another.' });
          }
          const board = yield* edit.createBoard(who, v.kind, yield* freeKey(team.key), v.name);
          yield* Effect.gen(function* connect() {
            yield* setKey(who, board.id, v.key);
            yield* setSettings(who, board.id, { on: true, team: team.id, label: '', comments: true });
            yield* importStates(who, board.id);
          }).pipe(
            Effect.catchTag('LinearUnreachable', (error) =>
              Effect.fail(
                new LinearRefused({ message: `Made ${board.key}, but ${error.message} Finish in its settings.` }),
              ),
            ),
          );
          yield* schedule(board.id, false); // the import's pull comes first; it starts the schedule when done
          const job = yield* Effect.orDie(jobs.linearImport(board.id, who.email));
          return { board: yield* linear.fresh(board.id), job };
        }),
    } satisfies LinearSettingsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LinearBoardService.layer));
}
