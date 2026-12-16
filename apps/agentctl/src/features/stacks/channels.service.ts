// The files a person's channels service needs on the host: its folders, its keys and the queue's users. What each is
// named and owned by is utils/channels.ts.
import { CHANNELS_UID } from '@agentlab/core/channels';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import {
  aclDir,
  aclFile,
  belowData,
  channelsOf,
  companionKey,
  COMPANION_GID,
  companionsOf,
  keysDir,
  people,
  queueAcl,
  queueKey,
  queueUsers,
  secretsOf,
  wantedFolders,
} from './utils/channels.ts';
import { GOWA_UID } from './utils/compose.ts';

export interface StacksChannels {
  // `path` below `data` made (root's folders above it as needed), its owner and mode set through its open handle: the
  // channels service and companions write in some of these folders, and a link swapped in is never followed
  folder(data: string, path: string, uid: number, gid: number, mode: number): Effect.Effect<void>;
  // a person's channel folders, keys and WhatsApp bridge keys; each made once, owned as the containers need
  files(cfg: Cluster, plan: Plan): Effect.Effect<void, Failed | TimeoutExpired>;
}

export class StacksChannelsService extends Context.Service<StacksChannelsService, StacksChannels>()(
  'agentlab/stacks/StacksChannelsService',
) {
  static make(util: UtilApi): StacksChannels {
    const token = (bytes: number): Effect.Effect<string> => Effect.sync(() => randomBytes(bytes).toString('hex'));

    const folder = (data: string, path: string, uid: number, gid: number, mode: number): Effect.Effect<void> =>
      Effect.sync(() => {
        const rel = belowData(data, path);
        const up = dirname(rel);
        using parent = new SafeFolder(data, up === '.' ? '' : up, { create: true, uid: 0 });
        parent.makeFolder(basename(rel), uid, gid, mode);
      });

    const keyFile = (path: string, gid: number): Effect.Effect<void> =>
      Effect.gen(function* keying() {
        const key = ((yield* util.readText(path)) ?? '').trim() || (yield* token(32));
        yield* util.writeAtomic(path, `${key}\n`, 0o640, { uid: CHANNELS_UID, gid });
      });

    const files = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* making() {
        for (const who of people(cfg)) {
          const keys = keysDir(cfg, who);
          const mine = channelsOf(cfg, who);
          const companions = companionsOf(cfg, who);
          for (const [path, uid, gid, mode] of wantedFolders(cfg, who)) {
            if (yield* util.isDir(path)) continue;
            yield* plan.change(`create ${path}`, null, folder(cfg.data, path, uid, gid, mode));
          }
          if (!(yield* util.exists(`${keys}/control.key`))) {
            yield* plan.change(`create ${who}'s channels control key`, null, keyFile(`${keys}/control.key`, 0));
          }
          for (const c of companions) {
            if (yield* util.exists(companionKey(cfg, who, c))) continue;
            yield* plan.change(
              `create ${c}'s key for ${who}'s channels`,
              null,
              keyFile(companionKey(cfg, who, c), COMPANION_GID),
            );
          }
          for (const [user, gid] of queueUsers(cfg, who)) {
            if (yield* util.exists(queueKey(cfg, who, user))) continue;
            yield* plan.change(
              `create ${user}'s password on ${who}'s channels queue`,
              null,
              keyFile(queueKey(cfg, who, user), gid),
            );
          }
          const acl = `${aclDir(cfg, who)}/users.acl`;
          const passwords = new Map<string, string>();
          for (const [user] of queueAcl(cfg, who)) {
            passwords.set(user, ((yield* util.readText(queueKey(cfg, who, user))) ?? '').trim());
          }
          const password = (user: string): string => passwords.get(user) ?? '';
          const want = aclFile(queueAcl(cfg, who), password);
          if ((yield* util.readText(acl)) !== want) {
            yield* plan.change(
              `write ${who}'s channels queue users`,
              null,
              util.writeAtomic(acl, want, 0o600, { uid: CHANNELS_UID, gid: CHANNELS_UID }),
            );
          }
          for (const c of mine.filter((x) => x.app === 'whatsapp')) {
            const env = `${secretsOf(cfg, c.id)}/whatsapp-gowa.env`;
            if (yield* util.exists(env)) continue;
            const text = `APP_BASIC_AUTH=channels:${yield* token(16)}\nWHATSAPP_WEBHOOK_SECRET=${yield* token(32)}\n`;
            yield* plan.change(
              `create ${c.id}'s WhatsApp bridge keys`,
              null,
              util.writeAtomic(env, text, 0o640, { uid: CHANNELS_UID, gid: GOWA_UID }),
            );
          }
        }
      });

    return { folder, files };
  }

  static layer: Layer.Layer<StacksChannelsService, never, Util> = Layer.effect(
    StacksChannelsService,
    Effect.gen(function* made() {
      return StacksChannelsService.of(StacksChannelsService.make(yield* Util));
    }),
  );
}
