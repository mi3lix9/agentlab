// Whose a chat is: the companion that started it over the bridge, the record it speaks for, and a start still running.
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { chats } from '#tests/support/accounts/tables.ts';
import { ChatsService, START_KEPT_MS } from '#backend/src/features/chats/index.ts';
import type { ChatsShape } from '#tests/support/accounts/layers.ts';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function opened(): { owners: ChatsShape; db: Db } {
  const { db, close } = openMigrated(':memory:', MIGRATIONS.accounts);
  closers.push(close);
  const owners = Effect.runSync(
    ChatsService.pipe(Effect.provide(ChatsService.layer), Effect.provide(Database.layer(db))),
  );
  return { owners, db };
}

const run = <A>(e: Effect.Effect<A>): Promise<A> => Effect.runPromise(e);
const start = { companionId: 'leafy', personaId: 'p-leafy', requestId: 'leafy/r1', atMs: 1_000 };

describe('chats', () => {
  test('a bridge chat is its companion’s alone; a granted one its record’s; the agent’s own nobody’s', async () => {
    const { owners, db } = opened();
    await run(owners.startedOverBridge({ threadId: 't-bot', ...start }));
    db.insert(chats).values({ threadId: 't-granted', purpose: 'mention', personaId: 'p-sage', createdMs: 1 }).run();
    expect(await run(owners.owns('leafy', 'p-leafy', 't-bot'))).toBe(true);
    expect(await run(owners.owns('sage', 'p-leafy', 't-bot'))).toBe(false); // the record alone is not enough
    expect(await run(owners.owns('sage', 'p-sage', 't-granted'))).toBe(true);
    expect(await run(owners.owns('leafy', 'p-leafy', 't-granted'))).toBe(false);
    expect(await run(owners.owns('leafy', undefined, 't-own'))).toBe(false);
    expect([await run(owners.bridged('t-bot')), await run(owners.bridged('t-granted'))]).toEqual([true, false]);
    expect(await run(owners.speaksFor('t-bot'))).toBe('p-leafy');
    expect(await run(owners.speaksFor('t-own'))).toBe('');
  });

  test('a retried start gets its chat back for a day, then the request id opens a new one', async () => {
    const { owners, db } = opened();
    await run(owners.startedOverBridge({ threadId: 't1', ...start }));
    expect(await run(owners.keptStart('leafy/r1', 1_000 + START_KEPT_MS - 1))).toBe('t1');
    expect(await run(owners.keptStart('leafy/r2', 1_000))).toBeUndefined();
    expect(await run(owners.keptStart('leafy/r1', 1_000 + START_KEPT_MS))).toBeUndefined();
    expect(db.select().from(chats).get()).toMatchObject({ threadId: 't1', requestId: null, companionId: 'leafy' });
  });

  test('a chat still starting waits for its record; past the wait it gets none, after a start ends it is the agent’s', async () => {
    const { owners } = opened();
    let open: ((thread: string) => void) | undefined;
    const starting = run(
      owners.granting(
        Effect.callback<string>((resume) => {
          open = (thread) => {
            resume(Effect.succeed(thread));
          };
        }).pipe(Effect.tap((threadId) => owners.startedOverBridge({ threadId, ...start }))),
      ),
    );
    const asked = run(owners.speaksFor('t-new', 5_000));
    expect(await run(owners.speaksFor('t-other', 10))).toBeUndefined(); // a start is running: can't say yet
    open?.('t-new');
    expect(await starting).toBe('t-new');
    expect(await asked).toBe('p-leafy');
    expect(await run(owners.speaksFor('t-other', 10))).toBe(''); // nothing starting: the agent's own
  });

  test('a mention’s chat keeps its record and mention; archiving keeps the row', async () => {
    const { owners, db } = opened();
    db.run(
      "insert into mentions (mention_id, issue, root, companion, thread, state, at_ms) values ('m1', 'i', 'c', 'p', '', 'chat', 1000)",
    );
    await run(owners.startedForMention({ threadId: 't-m', mentionId: 'm1', personaId: 'p-sage', atMs: 7 }));
    await run(owners.archived('t-m', 9));
    expect(db.select().from(chats).get()).toMatchObject({
      threadId: 't-m',
      purpose: 'mention',
      mentionId: 'm1',
      personaId: 'p-sage',
      createdMs: 7,
      archivedMs: 9,
    });
  });
});
