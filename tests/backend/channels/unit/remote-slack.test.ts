import '#tests/backend/support/companion/harness.ts';
import { expect, test } from 'bun:test';
import type { ChannelLink } from '@agentlab/platform/chat/remote';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';
import { remoteSlack } from '#backend/src/features/channels/utils/remote-slack.ts';

test("a file is fetched by the channel that holds the bot token, never from the companion's own secrets", async () => {
  const asked: string[] = [];
  const files = {
    fetchFile: (f: { id?: string }, folder: string) => {
      asked.push(`fetchFile ${String(f.id)} ${folder}`);
      return Promise.resolve<[string, string]>(['/files/x/a.pdf', '']);
    },
    fetchRef: (ref: string, folder: string) => {
      asked.push(`fetchRef ${ref} ${folder}`);
      return Promise.resolve<[string, string]>(['/files/x/b.pdf', '']);
    },
    download: (list: readonly { id?: string }[], folder: string) => {
      asked.push(`download ${list.map((f) => String(f.id)).join(',')} ${folder}`);
      return Promise.resolve(['/agent/files/x/a.pdf']);
    },
  };
  const t = remoteSlack(
    channelContext('slack'),
    { prefix: null, link: {} as ChannelLink, spool: '/spool' },
    { botUser: () => 'U_BOT', dmOwner: () => 'D_OWNER', files },
    false,
  );
  expect(await t.fetchFile({ id: 'F1' }, 'req')).toEqual(['/files/x/a.pdf', '']);
  expect(await t.fetchRef('F2', 'req')).toEqual(['/files/x/b.pdf', '']);
  expect(await t.download([{ id: 'F1' }, { id: 'F3' }], 'req')).toEqual(['/agent/files/x/a.pdf']);
  expect(asked).toEqual(['fetchFile F1 req', 'fetchRef F2 req', 'download F1,F3 req']);
});
