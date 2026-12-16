// The web app's calls as packages/core/src/hub.ts has them reach the hub's routes and answer in its shapes.
import { AgentCompanions } from '@agentlab/core/accounts';
import { ActivityPage, hub, NowBoard, Toast } from '@agentlab/core/hub';
import {
  AccountsPage,
  AgentNudge,
  AgentPage,
  Agents,
  FailedChat,
  PausedChat,
  WatchesPage,
} from '@agentlab/core/hub-agents';
import { CasePage, Companion, CompanionSecrets, Instructions, Routing, TaskPage } from '@agentlab/core/hub-companions';
import {
  ChannelsPage,
  Cleanup,
  Configs,
  DisplaySettings,
  JobsPage,
  Manage,
  Notifications,
  Secrets,
  Services,
  Storage,
} from '@agentlab/core/hub-system';
import { z } from 'zod';
import { beforeEach, describe, expect, test } from 'bun:test';
import { createECDH } from 'node:crypto';
import { ADAPTERS } from '@agentlab/core/chat-apps';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { b64 } from '#backend/src/features/push/index.ts';
import { get, post, proved, testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe("the hub's contract", () => {
  test('each POST answers with a toast for its input', async () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const subscription = {
      endpoint: 'https://push.example.com/c',
      keys: { p256dh: b64(ecdh.getPublicKey()), auth: 'a' },
    };
    const calls = [
      [hub.subscribe, { subscription }],
      [hub.unsubscribe, { endpoint: subscription.endpoint }],
      [hub.snooze, { key: 'scout/t2', until: Date.now() + HOUR_MS }],
      [hub.displayMode, { key: 'page.secrets', value: 'present' }],
      [hub.presenting, { toggle: true }],
    ] as const;
    for (const [c, input] of calls) {
      const sent = c.input.parse(input) as unknown;
      const a = await post(t, c.path, sent, ADMIN);
      expect([c.path, a.status, Toast.safeParse(a.json).success]).toEqual([c.path, 200, true]);
    }
  });

  test("the shell answers in its contract's shapes", async () => {
    for (const c of [hub.nav, hub.overview, hub.chatApps]) {
      const a = await get(t, c.path, ADMIN);
      const read = c.output.safeParse(a.json);
      expect([c.path, a.status, read.success ? '' : z.prettifyError(read.error)]).toEqual([c.path, 200, '']);
    }
  });

  test("each page answers in its contract's shapes", async () => {
    const pages: [string, z.ZodType][] = [
      ['/api/now', NowBoard],
      ['/api/activity?show=all&page=0', ActivityPage],
      ['/api/agents', Agents],
      ['/api/agents/admin', AgentPage],
      ['/api/agents/admin/accounts', AccountsPage],
      ['/api/agents/admin/companions', AgentCompanions],
      ['/api/agents/admin/nudges', z.object({ nudges: z.array(AgentNudge) })],
      ['/api/agents/admin/paused', z.object({ chats: z.array(PausedChat) })],
      ['/api/agents/admin/failed', z.object({ chats: z.array(FailedChat) })],
      ['/api/agents/admin/watches', WatchesPage],
      ['/api/companions/scout', Companion],
      ['/api/companions/scout/cases?show=all&limit=25', CasePage],
      ['/api/companions/scout/tasks', TaskPage],
      ['/api/companions/scout/routing', Routing],
      ['/api/companions/scout/instructions', Instructions],
      ['/api/companions/scout/secrets', CompanionSecrets],
      ['/api/channels', ChannelsPage],
      ['/api/services', Services],
      ['/api/configs', Configs],
      ['/api/storage', Storage],
      ['/api/cleanup', Cleanup],
      ['/api/jobs', JobsPage],
      ['/api/manage', Manage],
      ['/api/secrets', Secrets],
      ['/api/notifications', Notifications],
      ['/api/display', DisplaySettings],
    ];
    for (const [path, schema] of pages) {
      const a = await get(t, path, ADMIN);
      const read = schema.safeParse(a.json);
      expect([path, a.status, read.success ? '' : z.prettifyError(read.error)]).toEqual([path, 200, '']);
    }
  });

  test('/api/chat-apps answers the registry, in its order', async () => {
    const a = await get(t, hub.chatApps.path, ADMIN);
    expect((a.json as { apps: { id: string }[] }).apps.map((x) => x.id)).toEqual(ADAPTERS.map((x) => x.id));
  });
});
