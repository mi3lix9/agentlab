// What a call sees of WhatsApp media: the call's own, the message it replies to (someone else's) and the lead-up's,
// downloaded from GOWA and listed for the agent; a download that fails is said plainly, never left out.
import { agent, freshWa, gowa, inTheirChat, onlyTask, say } from './harness.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'bun:test';
import { AGENT_FILES, FILES } from '#tests/backend/support/companion/env.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { FRIEND, OWNER, PNG } from '@agentlab/platform/chat/whatsapp/fake';
import { SECOND_MS } from '@agentlab/platform/utils/time';

beforeEach(freshWa);

function now(): number {
  return Date.now();
}

// A message in GOWA's store (MessageInfo), `ago` seconds old.
function stored(
  id: string,
  content: string,
  ago: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const mine = extra['is_from_me'] === true;
  return {
    id,
    chat_jid: FRIEND,
    sender_jid: mine ? OWNER : FRIEND,
    sender_display_name: mine ? 'Sam' : 'Alex',
    content,
    timestamp: new Date(now() - ago * SECOND_MS).toISOString(),
    is_from_me: mine,
    media_type: '',
    filename: '',
    file_length: 0,
    ...extra,
  };
}

const PHOTO = { media_type: 'image', filename: 'image_20261205_000023.jpg', file_length: 145075 };

function downloads(): string[] {
  return gowa.calls.filter((c) => c.path.endsWith('/download')).map((c) => `${c.path} ${String(c.body['phone'])}`);
}

test("the owner's reply to a colleague's photo gets the photo, once, as the message replied to", async () => {
  const log = agent();
  gowa.history[FRIEND] = [
    stored('IMG1', '', 50, PHOTO),
    stored('T1', 'Ask leafy', 30),
    stored('T2', "Now see I haven't tested if leafy can see WhatsApp images", 10, { is_from_me: true }),
  ];
  await say('/leafy can you see this? If so, is it good for us?', {
    chat: FRIEND,
    replied_to_id: 'IMG1',
    replied_to_sender: FRIEND,
  });
  const [[, , prompt]] = log.started as [[string, string, string]];
  const [, task] = onlyTask();
  const folder = task.outbox;
  expect(prompt).toContain('Alex: Ask leafy');
  expect(prompt).toContain(
    'Alex (the message the new message replies to):\n    attached: image_20261205_000023.jpg (photo)',
  );
  expect(prompt).toContain(`- ${AGENT_FILES}/${folder}/image_20261205_000023.jpg`);
  expect(prompt).toContain(briefs.SEE);
  const lines = prompt.split('\n');
  const replied = lines.findIndex((l) => l.includes('(the message the new message replies to)'));
  expect(lines[replied + 2]).toContain('Sam: /leafy can you see this?'); // just before the call
  expect(downloads()).toEqual([`/message/IMG1/download ${FRIEND}`]); // once: not again as part of the lead-up
  expect(new Uint8Array(readFileSync(join(FILES, folder, 'image_20261205_000023.jpg')))).toEqual(PNG);
  expect(inTheirChat(FRIEND)).toEqual([['react', '👀']]); // reading media sends nothing
});

test('a replied-to photo that could not be downloaded is said so, with why', async () => {
  const log = agent();
  gowa.history[FRIEND] = [stored('IMG1', '', 50, PHOTO)];
  gowa.fail['/message/IMG1/download'] = [[500, 'failed to download media: media expired']];
  await say('/leafy is this good for us?', { chat: FRIEND, replied_to_id: 'IMG1', replied_to_sender: FRIEND });
  const [[, , prompt]] = log.started as [[string, string, string]];
  expect(prompt).toContain(
    'not attached: the replied-to photo could not be downloaded: failed to download media: media expired',
  );
  expect(prompt).not.toContain('attached: image_');
  expect(prompt).not.toContain('Attachments, downloaded for you');
});

test('a replied-to message older than the store page is read as the reply carried it, its media if it has any', async () => {
  const log = agent();
  gowa.history[FRIEND] = [stored('T9', 'see you', 3600)]; // their name, before the lead-up
  gowa.media['OLD1'] = 'statics/media/491700000002/2026-11-01/image_20261101_101010.jpg';
  await say('/leafy what is this?', { chat: FRIEND, replied_to_id: 'OLD1', replied_to_sender: FRIEND });
  gowa.media['OLD2'] = null; // words only
  await say('/leafy and this?', {
    chat: FRIEND,
    replied_to_id: 'OLD2',
    replied_to_sender: FRIEND,
    quoted_body: 'the March numbers',
  });
  const [[, , first], [, , second]] = log.started as [[string, string, string], [string, string, string]];
  expect(first).toContain('[earlier] Alex (the message the new message replies to):\n    attached: replied_OLD1.jpg');
  expect(second).toContain('[earlier] Alex (the message the new message replies to): the March numbers');
  expect(second).not.toContain('not attached'); // GOWA said it has no media: nothing failed
});

test("the call's own photo and the lead-up's voice note and document are attached", async () => {
  const log = agent();
  gowa.history[FRIEND] = [
    stored('V1', '', 40, { media_type: 'audio', filename: 'audio_20261205_000001.ogg', file_length: 9000 }),
    stored('D1', 'the offer', 20, { media_type: 'document', filename: 'offer.pdf', file_length: 80_000 }),
    stored('BIG', '', 15, { media_type: 'video', filename: 'video_1.mp4', file_length: 80 * 1024 * 1024 }),
  ];
  const p = await say('/leafy what is on this?', { chat: FRIEND, image: { url: 'https://mmg', caption: 'x' } });
  const [[, , prompt]] = log.started as [[string, string, string]];
  expect(prompt).toContain('attached: audio_20261205_000001.ogg (voice note or audio, no transcript)');
  expect(prompt).toContain('Alex: the offer\n    attached: offer.pdf (document)');
  expect(prompt).toContain('not attached: the video could not be downloaded: it is 80 MB, over the 50 MB it downloads');
  expect(prompt).toContain(`attached: image_${String(p['id']).slice(0, 12)}.jpg (photo)`);
  expect(downloads()).not.toContain(`/message/BIG/download ${FRIEND}`);
});

test("a follow-up's file that could not be downloaded is named in the turn", async () => {
  const log = agent();
  await say('/leafy check the offer', { chat: FRIEND });
  const [, task] = onlyTask();
  gowa.fail['/message/DOC9/download'] = [[500, 'message not found']];
  const file = { wa_id: 'DOC9', chat: FRIEND, name: 'offer.pdf', kind: 'document' };
  await tasks.followUp(task, 'and this one?', [file], (Number(task.trigger_ts) + 1).toFixed(6), 'thread');
  const sent = log.sent.at(-1)?.[1] ?? '';
  expect(sent).toContain("could not be saved for you: offer.pdf (couldn't download it: message not found)");
  expect(existsSync(join(FILES, task.outbox, 'offer.pdf'))).toBe(false);
});
