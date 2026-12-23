// What the installed app may keep on the device: the main screens' answers, never a secret, a form or a log.
import { expect, test } from 'vitest';
import { keeps } from '@/shared/api/kept';

test('the main screens are kept', () => {
  for (const key of [
    ['nav'],
    ['overview'],
    ['agent', 'a'],
    ['companion', 'leaf'],
    ['docket', 'board', 'NZ'],
    ['watches', 'a'],
  ])
    expect([key, keeps(key)]).toEqual([key, true]);
});

test('secrets, values, files, logs and messages are not', () => {
  for (const key of [
    ['secret', 'x'],
    ['secrets'],
    ['env', 'a', 'KEY'],
    ['config', 'x'],
    ['accounts', 'a'],
    ['logs', 'x', 1],
    ['companion', 'leaf', 'sent'],
    ['companion-secrets', 'leaf'],
    ['companion-tasks', 'leaf', {}],
    ['docket', 'issue', 'NZ-1'],
    [{}],
  ])
    expect([key, keeps(key)]).toEqual([key, false]);
});
