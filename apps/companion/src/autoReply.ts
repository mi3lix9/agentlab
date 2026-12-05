// Auto-reply (config.FEATURES, per channel): the companion answers when needed, untagged. Each message of the owner or of
// someone with access, in a channel the bot is in, goes to a decision model through TanStack AI's decide(): "addressed"
// (asked of it, or continuing its exchange: ask) and "wanted" (nothing asked, but an answer would help: chime). The
// provider is a choice (COMPANION_AUTO_REPLY_PROVIDER), not a dependency. A message opening with its name counts at once.
import { readFileSync } from 'node:fs';
import { boolean, decide as judge } from '@tanstack/ai';
import { createGeminiDecider } from '@tanstack/ai-gemini';
import { ollayaDecider } from '@tanstack/ai-ollaya';
import { createOpenaiDecider } from '@tanstack/ai-openai';
import { createOpenRouterDecider } from '@tanstack/ai-openrouter';
import { createTypesafeDecider } from '@tanstack/ai-typesafe';
import * as chat from './chat/index.ts';
import { NAME, feature, hasAccess, log, owner } from './config.ts';
import type { Message } from './shapes.ts';
import { key, state } from './state.ts';

export const AUTO_REPLY_WAIT = 5; // seconds the model gets (it answers in well under one); no answer by then: stay quiet
const CONTEXT = 6; // earlier messages of the thread the model sees

export type Verdict = { act: 'ask' | 'chime'; why: string } | null;

export const PROVIDERS = ['typesafe', 'openrouter', 'openai', 'gemini', 'ollaya'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const DEFAULT_MODELS: Record<Provider, string> = {
  typesafe: 'jev-latest',
  openrouter: '~typesafe/jev-latest',
  openai: 'gpt-6-luna',
  gemini: 'gemini-decision-1',
  ollaya: 'laya:latest',
};

const QUESTIONS = {
  addressed: boolean({
    instructions:
      'Is the latest message directed at the assistant, or a continuation of an exchange the assistant is already having with this person or of its task here?',
    criteria: {
      true: "The person is talking to the assistant, asks it something, or follows up on the assistant's last reply or task.",
      false:
        'The person is talking to someone else, to the whole group without expecting the assistant, or to nobody in particular.',
    },
  }),
  wanted: boolean({
    instructions: 'Would an answer from the assistant be welcome and useful right now, even though nobody asked it?',
    criteria: {
      true: 'The assistant can add something clearly useful: a known fix, a wrong fact to correct, a missing link, a request anyone here could do.',
      false:
        'An answer from the assistant would be noise or an interruption: small talk, thanks, people talking to each other.',
    },
  }),
};

export const provider = (): Provider => {
  const p = (process.env['COMPANION_AUTO_REPLY_PROVIDER'] ?? '').trim().toLowerCase();
  return (PROVIDERS as readonly string[]).includes(p) ? (p as Provider) : 'typesafe';
};

// The adapter of a provider; baseURL (optional) points it at another host. ollaya is a local server and needs no key.
export function adapterFor(which: Provider, model: string, apiKey: string, baseURL?: string) {
  const url = baseURL ? { baseURL } : {};
  switch (which) {
    case 'openrouter':
      return createOpenRouterDecider(model, apiKey, url);
    case 'openai':
      return createOpenaiDecider(model, apiKey, url);
    case 'gemini':
      return createGeminiDecider(model, apiKey, url);
    case 'ollaya':
      return ollayaDecider(model, url);
    case 'typesafe':
      return createTypesafeDecider(model, apiKey, url);
  }
}

export const threshold = (): number => {
  const n = Number(process.env['COMPANION_AUTO_REPLY_THRESHOLD'] || 0.6);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.6;
};

// The probability of an answer, 0..1; anything else counts as 0.
export const odds = (answer: unknown): number => {
  const p = (answer as { probability?: unknown } | null | undefined)?.probability;
  return typeof p === 'number' && p >= 0 && p <= 1 ? p : 0;
};

export const verdictOf = (addressed: number, wanted: number, at: number): Verdict =>
  addressed >= at
    ? { act: 'ask', why: `addressed ${addressed.toFixed(2)}` }
    : wanted >= at
      ? { act: 'chime', why: `useful ${wanted.toFixed(2)}` }
      : null;

// Should the companion answer this untagged message? null: stay quiet.
export async function needed(msg: Message): Promise<Verdict> {
  if (msg.mentioned || msg.dm || msg.bot || !msg.raw_text.trim() || !hasAccess(msg.user)) return null;
  const app = chat.appOf(msg.channel);
  if (!chat.features(app).some((f) => f.key === 'auto_reply') || feature(app, 'auto_reply') !== true) return null;
  if (!(await chat.botIn(msg.channel))) return null; // only where the bot is, never through the owner's token
  const before = msg.thread ? await earlier(msg) : [];
  const working = Boolean(state.tasks[key(msg.channel, msg.thread ?? msg.ts)]);
  const latest = { from: chat.name(msg.user ?? ''), text: chat.readable(msg.raw_text, msg.channel).slice(0, 4000) };
  const answers = await ask(
    {
      assistant: {
        name: NAME,
        description: `an AI assistant with tools (code, GitHub, issue tracker, browser, work apps) working for ${who()}`,
      },
      conversation: {
        kind: 'group chat with several people',
        channel: chat.channelName(msg.channel),
        recentMessages: before,
        assistantWorkingHere: working,
      },
      latestMessage: latest,
    },
    `${msg.channel} ${msg.ts}`,
  );
  if (!answers) return null;
  const at = threshold();
  const verdict = verdictOf(odds(answers['addressed']), odds(answers['wanted']), at);
  log.info('auto-reply', msg.channel, msg.ts, provider(), verdict?.why ?? 'no', '->', verdict?.act ?? 'no');
  return verdict;
}

// One decision call. The key file and env are read per call, so `agentctl secret set` takes effect without a restart.
export async function ask(state: unknown, where: string): Promise<Record<string, unknown> | null> {
  const which = provider();
  let apiKey = '';
  try {
    apiKey = readFileSync(process.env['COMPANION_AUTO_REPLY_KEY_FILE'] || '/run/auto-reply/key', 'utf8').trim();
  } catch {
    // no key: quiet
  }
  if (!apiKey && which !== 'ollaya') return null;
  try {
    const answers: unknown = await judge({
      adapter: adapterFor(
        which,
        process.env['COMPANION_AUTO_REPLY_MODEL'] || DEFAULT_MODELS[which],
        apiKey,
        process.env['COMPANION_AUTO_REPLY_BASE_URL'] || undefined,
      ) as never,
      state: state as never,
      questions: QUESTIONS as never, // the library's types clash with exactOptionalPropertyTypes
      timeout: AUTO_REPLY_WAIT * 1000,
    });
    return answers as Record<string, unknown>;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    log.info('auto-reply', where, which, typeof status === 'number' ? `HTTP ${status}` : (error as Error).name);
    return null;
  }
}

function who(): string {
  try {
    return (owner() && chat.name(owner())) || 'its owner';
  } catch {
    return 'its owner';
  }
}

async function earlier(msg: Message): Promise<{ from: string; text: string }[]> {
  try {
    const all = (await chat.replies(msg.channel, msg.thread ?? msg.ts)) ?? [];
    return all
      .filter((m) => m.ts !== msg.ts && !m.deleted && !m.notice)
      .slice(-CONTEXT)
      .map((m) => ({ from: m.name, text: chat.readable(m.raw_text, msg.channel).slice(0, 400) }));
  } catch {
    return [];
  }
}
