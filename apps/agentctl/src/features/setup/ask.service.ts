// What setup asks the person at a terminal, and the answers it works out from the flags, the replies and the machine.
import { Context, Effect, Layer } from 'effect';
import { readSync } from 'node:fs';
import { Failed } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { agentIds, checkAddress, checkEmail, checkNames, parsePeople, refusal, split } from './utils/people.ts';
import {
  blank,
  DEFAULT_NETBIRD_URL,
  NETWORK,
  REACH,
  type Answers,
  type Ask,
  type Asker,
  type ChoiceKey,
  type Facts,
  type Flags,
  type TextKey,
} from './utils/setup.ts';

export interface SetupAsk {
  // a line typed at the terminal (echoed), without its newline
  readLine: Ask;
  asker(flags: Flags, interactive: boolean, ask?: Ask): Asker;
  answers(flags: Flags, asker: Asker, machine: Facts): Effect.Effect<Answers, Fails>;
}

export class SetupAskService extends Context.Service<SetupAskService, SetupAsk>()('agentlab/setup/SetupAskService') {
  static make(util: UtilApi): SetupAsk {
    const readLine: Ask = (question) =>
      Effect.gen(function* reading() {
        yield* Effect.sync(() => process.stdout.write(question));
        const bytes: number[] = [];
        const one = Buffer.alloc(1);
        for (;;) {
          const n = yield* Effect.try({ try: () => readSync(0, one, 0, 1, null), catch: (error) => error }).pipe(
            Effect.catch((error) =>
              (error as NodeJS.ErrnoException).code === 'EAGAIN' ? Effect.succeed(-1) : Effect.die(error),
            ),
          );
          if (n === -1) continue;
          if (n !== 1 && !bytes.length) return yield* new Failed('interrupted: no answer before the input ended');
          if (n !== 1 || one[0] === 10) break;
          bytes.push(one[0] ?? 0);
        }
        return Buffer.from(bytes).toString('utf8');
      });

    const asker = (flags: Flags, interactive: boolean, ask: Ask = readLine): Asker => {
      const missing: string[] = [];
      return {
        flags,
        interactive,
        ask,
        missing,
        get: (key: TextKey, question, def, flag, check) =>
          Effect.gen(function* getting() {
            let value: string | null | undefined = flags[key];
            if (blank(value) && interactive) {
              const shown = blank(def) ? '' : ` [${def}]`;
              for (;;) {
                const reply: string | null = (yield* ask(`${question}${shown}: `)).trim() || (def ?? null);
                value = reply;
                const bad = check && !blank(reply) ? yield* Effect.sync(() => refusal(check, reply ?? '')) : undefined;
                if (!bad) break;
                yield* Effect.sync(() => process.stderr.write(`  ${bad.message}\n`));
              }
            }
            if (blank(value)) value = def;
            if (blank(value) || value === undefined || value === null) {
              missing.push(`--${(flag ?? key).replaceAll('_', '-')}`);
              return null;
            }
            const given = value;
            const refused = check ? yield* Effect.sync(() => refusal(check, given)) : undefined;
            if (refused) return yield* refused;
            return value;
          }),
        choose: (key: ChoiceKey, question, options, def) =>
          Effect.gen(function* choosing() {
            const keys = Object.keys(options);
            if (interactive && !flags[key]) {
              yield* util.say(question);
              for (const [i, k] of keys.entries()) yield* util.say(`  ${i + 1}. ${options[k]}`);
              for (;;) {
                const pick = (yield* ask(`Choose 1-${keys.length} [${keys.indexOf(def) + 1}]: `)).trim();
                if (!pick) return def;
                if (/^\d+$/.test(pick) && Number(pick) >= 1 && Number(pick) <= keys.length)
                  return keys[Number(pick) - 1] ?? def;
                if (pick in options) return pick;
              }
            }
            const value = flags[key] || def;
            if (!(value in options))
              return yield* new Failed(`--${key.replaceAll('_', '-')} must be one of: ${keys.join(', ')}`);
            return value;
          }),
        yes: (question, def = true) =>
          Effect.gen(function* confirming() {
            if (!interactive) return def;
            const reply = (yield* ask(`${question} [${def ? 'Y/n' : 'y/N'}]: `)).trim().toLowerCase();
            return reply ? reply.startsWith('y') : def;
          }),
      };
    };

    const answers = (flags: Flags, ask: Asker, machine: Facts): Effect.Effect<Answers, Fails> =>
      Effect.gen(function* answering() {
        const reach = yield* ask.choose('reach', 'How will you reach your agents?', REACH, flags.reach || 'me');
        const admin = yield* ask.get('admin', 'Your email (you are the admin)', null, null, checkEmail);
        const a: Partial<Answers> & { reach: string } = { reach, admin };
        const parsed = <T>(read: () => T): Effect.Effect<T, Fails> =>
          Effect.try({ try: read, catch: (error) => error as Fails });
        if (reach === 'me') {
          const defHost = machine.tailnet ? (machine.tailnet.split('.')[0] ?? '') : machine.name;
          a.domain = yield* ask.get('domain', 'The name you reach this machine by', defHost);
          const wanted = yield* ask.get('agents', 'Your agents (names, comma separated)', 'main', null, checkNames);
          a.agents = agentIds([[admin || 'you@example.com', 1]], split(wanted));
        } else {
          if (reach === 'tailnet') {
            a.domain = yield* ask.get('domain', "This machine's tailnet name", machine.tailnet || null);
            a.hub_domain = a.domain;
          } else if (reach === 'netbird') {
            a.domain = yield* ask.get('domain', "This machine's NetBird name", machine.netbird.fqdn || null);
            a.hub_domain = a.domain;
            a.netbird_address =
              (yield* ask.get(
                'netbird_address',
                "This machine's NetBird address",
                machine.netbird.address || null,
                null,
                checkAddress,
              )) ?? '';
            const url = yield* ask.get('netbird_url', 'The NetBird management address', DEFAULT_NETBIRD_URL);
            a.netbird_url = url ?? DEFAULT_NETBIRD_URL;
            const group = yield* ask.get(
              'netbird_users_group',
              'A NetBird group whose peers may sign in without being listed (optional)',
              '-',
            );
            a.netbird_users_group = group && group !== '-' ? group : '';
          } else {
            a.domain = yield* ask.get('domain', 'The address for the agents, e.g. agents.example.com');
            const zone = (a.domain || 'example.com').split('.').slice(1).join('.') || 'example.com';
            a.hub_domain = yield* ask.get('hub_domain', 'The address for the dashboard', `agents-hub.${zone}`);
            if (reach === 'cloudflare') {
              a.network = yield* ask.choose('network', 'Who can reach the addresses?', NETWORK, 'private');
              a.https = a.network === 'private' && flags.https !== false;
              a.zone = zone;
            }
            if (reach === 'tinyauth') {
              a.tinyauth_domain = yield* ask.get(
                'tinyauth_domain',
                'The address for the sign-in page',
                `agents-auth.${zone}`,
              );
            }
            a.allow_domains = split(
              yield* ask.get('allow_domains', 'Let everyone with an email at these domains sign in (optional)', '-'),
            );
          }
          const people = yield* ask.get(
            'people',
            'Who gets agents? emails, "=N" for more than one (e.g. sara@example.com=2, omar@example.com)',
            admin || null,
            null,
            parsePeople,
          );
          a.agents = people ? agentIds(yield* parsed(() => parsePeople(people))) : [];
        }
        const owners = new Set(a.agents.map(([email]) => email));
        a.storage = yield* ask.choose(
          'storage',
          'Disk space:',
          {
            shared: 'one pool for everyone (simplest)',
            'per-person': "a capped disk per person (one can't fill it for all)",
          },
          owners.size > 1 ? 'per-person' : 'shared',
        );
        a.android =
          flags.android ??
          (machine.kvm && (yield* ask.yes('Add the Android emulator (needs about 5 GB)?', machine.kvm)));
        a.ios = flags.ios ?? (yield* ask.yes('Add the iOS simulator (needs about 35 GB and an Xcode.xip)?', false));
        a.deploy = flags.deploy || 'compose';
        a.isolation = flags.isolation || (machine.wsl ? 'unconfined' : 'sysbox');
        a.name = flags.name || machine.name;
        a.tailscale = Boolean(machine.tailnet);
        return a as Answers;
      });

    return { readLine, asker, answers };
  }

  static layer: Layer.Layer<SetupAskService, never, Util> = Layer.effect(
    SetupAskService,
    Effect.gen(function* made() {
      return SetupAskService.of(SetupAskService.make(yield* Util));
    }),
  );
}
