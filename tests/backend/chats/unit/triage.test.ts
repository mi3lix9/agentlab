import { expect, test } from 'bun:test';
import {
  claudeArgv,
  claudeInput,
  claudeResult,
  codexArgv,
  loadImages,
  type ImageFiles,
  type TriageImage,
} from '#backend/src/features/chats/utils/triage.ts';

const png = (path: string): TriageImage => ({ path, mime: 'image/png', data: Buffer.from('png') });

test('codex takes each image as its own -i <file> ahead of the model flags, the prompt still on stdin', () => {
  const argv = codexArgv('gpt-x', 'high', '/tmp/out.txt', [png('/a/one.png'), png('/a/two.png')]);
  expect(argv).toEqual([
    'codex',
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '-s',
    'read-only',
    '-i',
    '/a/one.png',
    '-i',
    '/a/two.png',
    '-m',
    'gpt-x',
    '-c',
    'model_reasoning_effort="high"',
    '-o',
    '/tmp/out.txt',
    '-',
  ]);
  expect(codexArgv('gpt-x', undefined, '/tmp/out.txt')).not.toContain('-i');
});

test('claude reads stream-json only when images go with the prompt', () => {
  expect(claudeArgv('haiku', 'low')).not.toContain('--input-format');
  const argv = claudeArgv('haiku', 'low', true);
  expect(argv.slice(argv.indexOf('--input-format'))).toEqual([
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
  ]);
  const sent = JSON.parse(claudeInput('look', [png('/a/one.png')])) as {
    type: string;
    message: { content: unknown[] };
  };
  expect(sent.type).toBe('user');
  expect(sent.message.content).toEqual([
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('png').toString('base64') } },
  ]);
});

test('the answer of a stream-json call is its result line, and an error or none is a failure', () => {
  const line = (o: object) => `${JSON.stringify(o)}\n`;
  expect(claudeResult(line({ type: 'system' }) + line({ type: 'result', is_error: false, result: ' ok ' }))).toEqual({
    ok: true,
    text: 'ok',
  });
  expect(claudeResult(line({ type: 'result', is_error: true, result: 'boom' }))).toEqual({ ok: false, text: 'boom' });
  expect(claudeResult('not json\n')).toEqual({ ok: false, text: '' });
});

test('images are read only from under the root, by type and size, else refused with why', () => {
  const files: ImageFiles = {
    realPath: (p) => p,
    read: (p) => Buffer.alloc(p.endsWith('big.png') ? 4 * 1024 * 1024 : 3),
  };
  expect(loadImages('/root', ['/root/c/a.png'], files)).toEqual({
    images: [{ path: '/root/c/a.png', mime: 'image/png', data: Buffer.alloc(3) }],
  });
  expect(loadImages('/root', ['/elsewhere/a.png'], files)).toEqual({
    error: 'a.png is not an image the call may read',
  });
  expect(loadImages('/root', ['/root/c/notes.txt'], files)).toEqual({
    error: 'notes.txt is not an image the call may read',
  });
  expect(loadImages('/root', ['/root/c/big.png'], files)).toEqual({ error: 'big.png is too large' });
});
