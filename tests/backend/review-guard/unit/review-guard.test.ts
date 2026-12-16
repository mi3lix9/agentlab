import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import {
  refusal,
  refuseCommand,
  ReviewGuardOwnerClient,
  ReviewGuardService,
  ReviewLookupFailed,
} from '#backend/src/features/review-guard/index.ts';

const bash = (command: string): { tool_name: string; tool_input: { command: string } } => ({
  tool_name: 'Bash',
  tool_input: { command },
});

describe('what a review chat may not do', () => {
  test.each([
    'gh pr review 1 --approve',
    'gh pr review 1 --request-changes -b "no"',
    'gh pr review --approve -R example/repo 1',
    'gh -R example/repo pr merge 1 --squash',
    'gh pr comment 1 --body hi',
    'gh pr edit 1 --add-label x',
    'gh pr close 1',
    'gh issue comment 3 -b hi',
    'gh api -X POST repos/x/y/pulls/1/reviews',
    'gh api --method=PUT repos/x/y/pulls/1/merge',
    'gh api -XDELETE repos/x/y/issues/comments/1',
    'gh api repos/x/y/issues/1/comments -f body=hi',
    'gh api repos/x/y/issues/1/comments --field body=hi',
    'gh api repos/x/y/pulls/1/reviews --input review.json',
    'gh api -X GET repos/x/y/pulls/1 -f per_page=1',
    'git push',
    'git push origin HEAD:refs/heads/x',
    'git -C /tmp/repo push --force',
    'cd repo && git push',
    'git status; git push',
    'echo hi | xargs gh pr review 1 --approve',
    'FOO=1 sudo gh pr review 1 --approve',
    'bash -c "gh pr review 1 --approve"',
    'echo "$(gh pr review 1 --approve)"',
    'gh api repos/x/${REPO}/issues/1/comments -f body=hi',
    '{ gh pr review 1 --approve; }',
    'curl -X POST -d @r.json https://api.github.com/repos/x/y/pulls/1/reviews',
    'curl --data \'{"text":"hi"}\' https://hooks.slack.com/services/x',
    'wget --post-data=text=hi https://api.telegram.org/bot1/sendMessage',
  ])('refuses %s', (command) => {
    expect(refuseCommand(command)).not.toBe('');
  });

  test.each([
    'gh pr diff 1',
    'gh pr view 1 --json title,body',
    'gh pr checks 1 -R example/repo',
    'gh pr list --state open',
    'gh pr checkout 1',
    'gh api repos/x/y/pulls/1',
    'gh api -X GET repos/x/y/pulls/1/files --paginate',
    'gh api --method get repos/x/y',
    'gh api repos/x/y/pulls/1 --jq .title',
    'gh run view 1 --log',
    'git fetch origin',
    'git diff main...HEAD',
    'git log -S"push" --oneline',
    'git commit -m "gh pr review"',
    'echo "git push is not allowed"',
    'grep -rn "gh pr review" .',
    'curl -s https://api.github.com/repos/x/y/pulls/1',
    'curl -X POST -d @x.json http://127.0.0.1:3000/api/things',
    'cat review.json > /tmp/box/review.json',
    'bun test',
  ])('lets %s through', (command) => {
    expect(refuseCommand(command)).toBe('');
  });

  test('refuses the writing MCP tools of GitHub, Slack and mail, and lets their reads through', () => {
    for (const tool of [
      'mcp__github__merge_pull_request',
      'mcp__github__pull_request_review_write',
      'mcp__github__add_issue_comment',
      'mcp__claude_ai_Slack__slack_send_message',
      'mcp__claude_ai_Slack__slack_schedule_message',
      'mcp__claude_ai_Gmail__create_draft',
      'mcp__t3-code__pull_request_review',
      'mcp__t3-code__comment_on_issue',
      'mcp__channels__channel_send',
    ])
      expect(refusal({ tool_name: tool })).toBe(tool);
    for (const tool of [
      'mcp__github__pull_request_read',
      'mcp__github__get_file_contents',
      'mcp__github__list_commits',
      'mcp__github__search_code',
      'mcp__claude_ai_Slack__slack_read_channel',
      'mcp__claude_ai_Slack__slack_search_public_and_private',
      'mcp__t3-code__delegate_task',
      'mcp__t3-code__t3_thread_send',
      'mcp__linear__get_issue',
      'mcp__docket__create_issue',
    ])
      expect(refusal({ tool_name: tool })).toBe('');
  });

  test('reads a call by its tool and its command, and ignores the rest', () => {
    expect(refusal(bash('gh pr review 1 --approve'))).toBe('gh pr review');
    expect(refusal({ tool_name: 'Edit', tool_input: { command: 5 } })).toBe('');
    expect(refusal({ tool_name: 'Edit' })).toBe('');
    expect(refusal({})).toBe('');
  });
});

describe('the hook in a review chat and outside it', () => {
  const asked: string[] = [];
  const told: [string, string][] = [];
  let down = false;
  let tellDown = false;
  const owner = Layer.succeed(ReviewGuardOwnerClient, {
    reviewing: (thread) => {
      asked.push(thread);
      return down
        ? Effect.fail(new ReviewLookupFailed({ message: 'unreachable' }))
        : Effect.succeed(thread.startsWith('review-'));
    },
    refused: (thread, why) => {
      told.push([thread, why]);
      return tellDown ? Effect.fail(new ReviewLookupFailed({ message: 'unreachable' })) : Effect.void;
    },
  });
  const guard = Layer.effect(ReviewGuardService, ReviewGuardService.make).pipe(Layer.provide(owner));
  const verdict = (input: string, thread: string): Promise<string> =>
    Effect.runPromise(
      Effect.flatMap(Effect.service(ReviewGuardService), (g) => g.verdict(input, thread)).pipe(Effect.provide(guard)),
    );
  const refused = (command: string, thread: string): Promise<string> => verdict(JSON.stringify(bash(command)), thread);

  test('refuses what a review chat may not do, saying why, and lets its reads through', async () => {
    for (const command of [
      'gh pr review 1 --approve',
      'gh api -X POST repos/x/y/pulls/1/reviews',
      'git push',
      'curl -X POST -d x=1 https://slack.com/api/chat.postMessage',
    ])
      expect(await refused(command, 'review-1')).toContain('is refused: this is a review chat');
    expect(
      await verdict(JSON.stringify({ tool_name: 'mcp__claude_ai_Slack__slack_send_message' }), 'review-1'),
    ).toContain('is refused');
    for (const command of ['gh pr diff 1', 'gh api repos/x/y/pulls/1', 'git fetch origin']) {
      expect(await refused(command, 'review-1')).toBe('');
    }
  });

  test('tells the Accounts app of each refusal in a review chat, and refuses all the same when it cannot', async () => {
    told.length = 0;
    expect(await refused('git push', 'review-2')).toContain('is refused');
    expect(told).toEqual([['review-2', 'git push']]);
    expect(await refused('git push', 'other-chat')).toBe('');
    expect(told).toHaveLength(1);
    tellDown = true;
    try {
      expect(await refused('git push', 'review-2')).toContain('is refused');
    } finally {
      tellDown = false;
    }
  });

  test('refuses nothing in a chat that is not a review, or outside T3', async () => {
    for (const command of ['gh pr review 1 --approve', 'gh api -X POST repos/x/y/pulls/1/reviews', 'git push']) {
      expect(await refused(command, 'other-chat')).toBe('');
      expect(await refused(command, '')).toBe('');
    }
    expect(await verdict(JSON.stringify({ tool_name: 'mcp__github__merge_pull_request' }), 'other-chat')).toBe('');
  });

  test('asks whether a chat is a review only for a call it would refuse', async () => {
    asked.length = 0;
    await refused('gh pr diff 1', 'x');
    await refused('ls', 'x');
    await refused('git push', '');
    expect(asked).toEqual([]);
    await refused('git push', 'x');
    expect(asked).toEqual(['x']);
  });

  test('refuses when the Accounts app does not answer, and passes input it cannot read', async () => {
    down = true;
    try {
      expect(await refused('git push', 'review-1')).toContain('did not say whether this is a review chat');
      expect(await refused('gh pr diff 1', 'review-1')).toBe('');
      expect(await verdict('not json', 'review-1')).toBe('');
    } finally {
      down = false;
    }
  });
});

describe('the review-guard command', () => {
  const home = mkdtempSync(join(tmpdir(), 'review-guard-'));
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });
  // a HOME with no Accounts key and a thread id: nothing here can say that a chat is a review's
  const hook = (thread: string, command: string): { code: number; stderr: string } => {
    const ran = Bun.spawnSync(
      ['bun', join(import.meta.dir, '../../../../apps/backend/src/entry/agent-tools/review-guard.ts')],
      {
        stdin: new TextEncoder().encode(JSON.stringify(bash(command))),
        env: { PATH: process.env['PATH'] ?? '', HOME: home, ...(thread ? { T3CODE_THREAD_ID: thread } : {}) },
      },
    );
    return { code: ran.exitCode, stderr: ran.stderr.toString() };
  };

  test('lets a read, and any call outside T3, through without asking the Accounts app', () => {
    expect(hook('t3-1', 'gh pr diff 1').code).toBe(0);
    expect(hook('', 'git push').code).toBe(0);
  });

  test('blocks a write with exit 2 and a message for the model when the chat cannot be told apart', () => {
    const ran = hook('t3-1', 'gh pr review 1 --approve');
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain('gh pr review is refused');
  });
});
