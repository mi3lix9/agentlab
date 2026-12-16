// The cluster's people as Docket knows them: agent owners and admins, each with an @handle (the address's name unless
// taken; their own choice once they set one) and a display name. Docket has no accounts of its own. People who left
// keep their row, so history reads well and nobody else takes their handle.
import { HANDLE, handleOf } from '@agentlab/core/docket-model';
import { emailKey } from '@agentlab/core/person-rules';
import { oneLine } from '@agentlab/core/text-rules';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
import { PeopleRepository, type PersonRow } from './repository.ts';
import { peopleOf } from './utils/cluster.ts';
import { baseHandle, freeHandle, nameOf } from './utils/names.ts';

export class PeopleService extends Context.Service<
  PeopleService,
  {
    readonly emailsOf: () => Effect.Effect<string[]>; // the cluster's people now, by address
    readonly syncPeople: () => Effect.Effect<void>; // adds the cluster's new people, each with a free handle
    // as shown: the name they chose, else Linear's, else the address's
    readonly person: (email: string) => Effect.Effect<PersonRow | undefined>;
    // one of the cluster's people now; someone who left is nobody
    readonly byHandle: (handle: string) => Effect.Effect<PersonRow | undefined>;
    readonly inCluster: (email: string) => Effect.Effect<boolean>;
    readonly displayName: (email: string) => Effect.Effect<string>;
    // their own handle and name; a handle is unique and never another's agent's id
    readonly setHandle: (email: string, handle: string, name?: string) => Effect.Effect<PersonRow, HandleRefused>;
  }
>()('agentlab/people/PeopleService', {
  make: Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const repo = yield* PeopleRepository;
    let synced = ''; // the people the table was last brought up to date with
    const emailsOf = () => Effect.sync(() => peopleOf(cluster()));
    const syncPeople = () =>
      Effect.gen(function* syncing() {
        const emails = yield* emailsOf();
        const stamp = emails.join(',');
        if (synced === stamp) return;
        const known = new Set(yield* repo.emails);
        const taken = new Set(yield* repo.handles);
        for (const email of emails.filter((e) => !known.has(e))) {
          const handle = freeHandle(baseHandle(email), taken);
          taken.add(handle);
          yield* repo.insert({ email, handle, name: nameOf(email), handleSet: false });
        }
        synced = stamp;
      });
    const shown = (row: PersonRow | undefined) =>
      Effect.gen(function* showing() {
        if (!row || row.name !== nameOf(row.email)) return row;
        const linear = (yield* repo.linearNames(row.email)).find(Boolean);
        return linear ? { ...row, name: linear } : row;
      });
    const holder = (handle: string) =>
      Effect.gen(function* holding() {
        yield* syncPeople();
        return yield* repo.byHandle(handle.toLowerCase());
      });
    const inCluster = (email: string) => Effect.map(emailsOf(), (all) => all.includes(emailKey(email)));
    const person = (email: string) =>
      Effect.gen(function* finding() {
        yield* syncPeople();
        return yield* shown(yield* repo.byEmail(emailKey(email)));
      });
    return {
      emailsOf,
      syncPeople,
      person,
      inCluster,
      byHandle: (handle) =>
        Effect.gen(function* byHandle() {
          const row = yield* holder(handle);
          return row && (yield* inCluster(row.email)) ? yield* shown(row) : undefined;
        }),
      displayName: (email) => Effect.map(person(email), (p) => p?.name ?? email),
      setHandle: (email, handle, name) =>
        Effect.gen(function* setHandle() {
          yield* syncPeople();
          const me = yield* repo.byEmail(emailKey(email)); // as stored, not shown
          if (!me) return yield* new NotInCluster({ message: 'You are not one of this cluster’s people.' });
          const wanted = handleOf(handle);
          if (!HANDLE.test(wanted))
            return yield* new BadHandle({
              message: 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.',
            });
          const other = yield* holder(wanted);
          const agent = cluster().agents.some((a) => a.id === wanted && a.owner !== email);
          if ((other && other.email !== me.email) || agent)
            return yield* new HandleTaken({ message: `@${wanted} is taken.` });
          const display = name === undefined ? me.name : oneLine(name) || me.name;
          const set = { handle: wanted, name: display, handleSet: true };
          yield* repo.update(me.email, set);
          return { ...me, ...set };
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PeopleRepository.layer));
}
