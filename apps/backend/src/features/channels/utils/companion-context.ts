// What each chat app's transport (@agentlab/platform/chat) gets from the companion: who it is, its secrets, files and
// store, and the companion's own decisions about handling (its settings: who may give work, the trigger, features).
// Each decision reads the companion when asked, so a setting changed on the hub applies at once. `key` is the channel's
// key (the companion's keyFor): the app itself when the companion runs it.
import type { ChannelContext } from '@agentlab/platform/chat';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { companion } from './companion.ts';

export function channelContext(app: ChatApp, key: string = app): ChannelContext {
  const config = companion();
  return {
    app,
    id: config.ID,
    name: config.NAME,
    log: config.log,
    secret: config.SECRET,
    files: config.FILES,
    agentFiles: config.AGENT_FILES,
    store: config.COMP,
    policy: {
      owner: () => config.ownerIn(key),
      learnOwner: (uid) => {
        config.learnOwner(key, uid);
      },
      hasAccess: (uid) => config.hasAccess(uid),
      accessList: () => config.accessList(),
      giveAccess: (uid, on) => config.giveAccess(uid, on),
      dryRun: () => config.dryRun(),
      feature: (feature) => config.feature(key, feature),
      replaceChannel: (old, next) => config.replaceChannel(old, next),
      guestHoldMs: () => config.GUEST_HOLD_MS,
      triggers: () => [],
    },
  };
}
