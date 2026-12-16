// The model a chat started outside a project of its own runs on.
import { describe, expect, test } from 'bun:test';
import { chatModel } from '#packages/t3/src/models.ts';

const MANIFEST = {
  currentModels: { codex: ['gpt-6-astra', 'gpt-6-luna'], claudeAgent: ['claude-fable-5-2', 'claude-opus-5-5'] },
  providers: {
    codex: { models: [{ slug: 'gpt-6-astra', status: 'current' }] },
    claudeAgent: { defaults: { chat: 'claude-opus-5-5' }, models: [{ slug: 'claude-opus-5-5', status: 'current' }] },
  },
};

describe('the model a chat started outside a project of its own runs on', () => {
  const manifest = { manifest: MANIFEST };

  test("the agent's own T3 default wins while its provider is on", () => {
    const settings = { defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-luna' } };
    expect(chatModel(settings, manifest)).toEqual(['codex', 'gpt-6-luna']);
  });

  test("a default on a provider that is turned off is passed over for Claude's chat model", () => {
    const settings = {
      defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-luna' },
      providerInstances: { codex: { driver: 'codex', enabled: false } },
    };
    expect(chatModel(settings, manifest)).toEqual(['claudeAgent', 'claude-opus-5-5']);
  });

  test('a Claude instance of its own counts as Claude; without the chat default the first current model', () => {
    const settings = {
      providerInstances: { claudeAgent: { enabled: false }, work: { driver: 'claudeAgent', enabled: true } },
    };
    const bare = { manifest: { ...MANIFEST, providers: {} } };
    expect(chatModel(settings, bare)).toEqual(['work', 'claude-fable-5-2']);
  });

  test('Claude off: any enabled provider with a model; none at all: null', () => {
    const off = { providerInstances: { claudeAgent: { enabled: false } } };
    expect(chatModel(off, manifest)).toEqual(['codex', 'gpt-6-astra']);
    expect(
      chatModel({ providerInstances: { claudeAgent: { enabled: false }, codex: { enabled: false } } }, manifest),
    ).toBeNull();
    expect(chatModel({}, {})).toBeNull();
  });
});
