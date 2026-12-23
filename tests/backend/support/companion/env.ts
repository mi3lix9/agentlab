// Fake secrets and folders, set before the companion's config is made (it reads them once): every test file imports this
// first, through harness.ts. The companion's channels are one with bare ids per app of COMPANION_TEST_APPS (the suite
// runner sets it, suites.test.ts; else Slack alone), unless the suite set COMPANION_CHANNELS itself.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = process.env['COMPANION_TEST_ROOT'] ?? mkdtempSync(join(tmpdir(), 'companion-test-'));
process.env['COMPANION_TEST_ROOT'] = ROOT;
for (const sub of ['secrets', 'data', 'files']) mkdirSync(join(ROOT, sub), { recursive: true });

export const OWNERS = { slack: 'U_OWNER', telegram: '1001', discord: '1100000000000000001' } as const;
// The transports the tests plug in read their tokens from the companion's secrets (the channels service's, in a run).
const FAKE_SECRETS: Record<string, string> = {
  'bot-token.txt': 'xoxb-test',
  'app-token.txt': 'xapp-test',
  'user-token.txt': 'xoxp-test',
  'telegram-bot-token.txt': '123:TEST-TOKEN',
  'discord-bot-token.txt': 'discord-TEST-TOKEN',
  'whatsapp-gowa.env': 'APP_BASIC_AUTH=companion:secret\nWHATSAPP_WEBHOOK_SECRET=webhook-secret\n',
  'agent-key.txt': 'key',
};
for (const [name, value] of Object.entries(FAKE_SECRETS)) writeFileSync(join(ROOT, 'secrets', name), value);

const ownChannels = !process.env['COMPANION_CHANNELS'];
if (ownChannels) {
  const apps = (process.env['COMPANION_TEST_APPS'] || 'slack').split(',');
  process.env['COMPANION_CHANNELS'] = JSON.stringify(apps.map((app) => ({ channel: `leafy-${app}`, app, bare: true })));
}
process.env['COMPANION_SECRETS'] = join(ROOT, 'secrets');
process.env['COMPANION_DATA'] = join(ROOT, 'data');
process.env['COMPANION_FILES'] = join(ROOT, 'files');
process.env['COMPANION_NAME'] ||= 'Leafy';
// An agent address that is none: a call no test fakes fails at once, where a host name waits on the machine's DNS.
process.env['COMPANION_BRIDGE'] ||= 'none://agent';

// The companion's config, made once from the environment above and registered with the features, as its start does
// (imported after the environment is set).
const [{ CompanionConfig, useCompanionConfig }, { attachCompanion, settingsAccess }] = await Promise.all([
  import('#backend/src/core/companion-config.ts'),
  import('#backend/src/features/companions/index.ts'),
]);
export const config = CompanionConfig.make({ env: process.env, settings: settingsAccess });
useCompanionConfig(config);
attachCompanion(config);
export const {
  AGENT_DOWN_LIMIT_MS,
  AGENT_FILES,
  AGENT_RESTART_MS,
  COMP,
  FILES,
  ID,
  NAME,
  RESUME_GRACE_MS,
  SECRETS,
  log,
} = config;

// Each channel's owner, as its directory tells the companion (WhatsApp's is whoever links it).
if (ownChannels) {
  const { qualify } = await import('@agentlab/core/chat-apps');
  for (const [app, id] of Object.entries(OWNERS))
    if (config.KEYS.includes(app)) config.learnOwner(app, qualify(app, id));
}

export const COMPANION_DIR = join(ROOT, 'data');
// bot/projects.py's route for a message that names no project
export const ROUTE = { project: '/workspace/platform', by: 'default', why: 'nothing named a project' } as const;
