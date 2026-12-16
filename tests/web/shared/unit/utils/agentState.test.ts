import type { NowAgent } from '@agentlab/core/hub';
import { agentState, chatsLine, chatSince, chatTitle, pageOf, stateLink } from '@/shared/utils/agentState';
import { timeOfDay } from '@/shared/utils/format';

const idle: NowAgent = {
  name: 'demo',
  chat: '',
  chats: [],
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  limited: 0,
  resumesAt: null,
};
const at = Date.now() + 1_800_000;

describe('agentState', () => {
  it('reads chats a usage limit paused as waiting on someone, with when they resume', () => {
    expect(agentState({ ...idle, limited: 3, resumesAt: at })).toEqual({
      state: 'someone',
      step: `3 chats paused for the usage limit · resumes ${timeOfDay(at)}`,
    });
    expect(agentState({ ...idle, limited: 1 }).step).toBe(
      '1 chat paused for the usage limit · resumes when the limit resets',
    );
  });

  it('is stuck only for real failures, and says what is paused beside them', () => {
    expect(agentState({ ...idle, failed: 2 })).toEqual({ state: 'stuck', step: '2 chats failed in the last 6 h' });
    expect(agentState({ ...idle, failed: 1, limited: 2 }).step).toBe(
      '1 chat failed in the last 6 h · 2 chats paused for the usage limit · resumes when the limit resets',
    );
  });

  it('is no longer stuck once every failed chat has recovered', () => {
    expect(agentState({ ...idle, failed: 3, recovered: 1 })).toEqual({
      state: 'stuck',
      step: '2 failing · 1 recovered',
    });
    expect(agentState({ ...idle, failed: 2, recovered: 2, done: 4 })).toEqual({
      state: 'done',
      step: '4 done in the last 6 h',
    });
  });

  it('working and waiting on you come first', () => {
    expect(agentState({ ...idle, running: 1, limited: 2 }).state).toBe('working');
    expect(agentState({ ...idle, waiting: 1, limited: 2 }).state).toBe('you');
  });

  it('the card of a running agent opens its list of running chats', () => {
    expect(stateLink('demo', 'working')).toBe('/agents/demo#running');
    expect(stateLink('demo', 'you')).toBe('/agents/demo#running');
    expect(pageOf({ name: 'demo', mine: true }, 'working')).toBe('/agents/demo');
  });

  it('says what each count counts, and names the chats when it may', () => {
    expect(agentState({ ...idle, running: 3 }).step).toBe('3 chats working');
    expect(agentState({ ...idle, waiting: 1, running: 2 }).step).toBe('1 chat asking you · 2 chats working');
    const chat = (title: string, waiting = false) => ({
      thread: title,
      title,
      since: 1000,
      waiting,
      background: false,
      link: '',
    });
    const chats = [chat('Migrate billing to the new API'), chat('Fix login', true), chat('Docs')];
    expect(chatsLine({ ...idle, running: 3, chats })).toBe('3 chats · Migrate billing t… · 1 asks you');
    expect(chatsLine({ ...idle, running: 3 })).toBe(''); // not your agent: counts only
  });

  it('names a chat, and says how long it has run', () => {
    const chat = { thread: 't', title: '  ', since: 1_000_000, waiting: false, background: false, link: '' };
    expect(chatTitle(chat)).toBe('Untitled chat');
    expect(chatTitle({ ...chat, title: 'Fix login' })).toBe('Fix login');
    expect(chatSince(chat, 1_000_000 + 7 * 60_000)).toBe('7 min');
  });
});
