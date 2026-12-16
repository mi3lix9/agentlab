// Sign-in sessions: each official CLI's login (claude, codex, gh, eas, mcp-remote, TeamClaude) runs in a tmux session
// that stays open after it finishes, so the page can read the link, the code and the result from its screen. A
// session's life (idle, running, finished), how it was started (Codex's browser sign-in) and the sign-in link it showed
// are one machine per flow.
import { assign, createActor, setup, type Actor } from 'xstate';
import type { ShellRunner } from '@/core/shell.ts';

export interface Sessions {
  active(flow: string): Promise<boolean>;
  screen(flow: string): Promise<string>;
  start(flow: string, cmd: string): Promise<void>;
  stop(flow: string): Promise<void>;
  type(flow: string, text: string): Promise<void>; // typed, then Enter
  key(flow: string, name: string): Promise<void>; // a tmux key name: Enter, Up, Down, Escape
}

export function sessionName(flow: string): string {
  return `login-${flow}`;
}

export function tmuxSessions(sh: ShellRunner): Sessions {
  const tmux = (...args: string[]) => sh.exec(['tmux', ...args]);
  return {
    active: async (flow) => (await tmux('has-session', '-t', sessionName(flow))).code === 0,
    screen: async (flow) => {
      const r = await tmux('capture-pane', '-p', '-J', '-t', sessionName(flow)); // -J rejoins wrapped lines (long URLs)
      return r.code === 0 ? r.stdout.trimEnd() : '';
    },
    start: async (flow, cmd) => {
      await tmux('kill-session', '-t', sessionName(flow));
      const shown = `${cmd}; echo; echo '[login finished]'; sleep 900`;
      await tmux('new-session', '-d', '-s', sessionName(flow), '-x', '400', '-y', '60', 'bash', '-lc', shown);
    },
    stop: async (flow) => {
      await tmux('kill-session', '-t', sessionName(flow));
    },
    type: async (flow, text) => {
      await tmux('send-keys', '-t', sessionName(flow), '-l', text);
      await tmux('send-keys', '-t', sessionName(flow), 'Enter');
    },
    key: async (flow, name) => {
      await tmux('send-keys', '-t', sessionName(flow), name);
    },
  };
}

type LoginEvent =
  { type: 'START'; how: string } | { type: 'LINK'; url: string } | { type: 'FINISHED' } | { type: 'STOP' };

export const loginMachine = setup({
  types: { context: {} as { how: string; link: string }, events: {} as LoginEvent },
}).createMachine({
  id: 'login',
  initial: 'idle',
  context: { how: 'default', link: '' },
  on: {
    START: { target: '.running', reenter: true, actions: assign({ how: ({ event }) => event.how, link: '' }) },
    LINK: { actions: assign({ link: ({ event }) => event.url }) },
    STOP: { target: '.idle', actions: assign({ link: '' }) },
  },
  states: {
    idle: {},
    running: { on: { FINISHED: 'finished' } },
    finished: {},
  },
});

// The machines of every flow this process started; a flow it never started is idle, started the default way.
export class Logins {
  private readonly actors = new Map<string, Actor<typeof loginMachine>>();
  private readonly starts: ((flow: string, at: number) => void)[] = [];
  readonly sessions: Sessions;

  constructor(sessions: Sessions) {
    this.sessions = sessions;
  }

  private actor(flow: string): Actor<typeof loginMachine> {
    let actor = this.actors.get(flow);
    if (!actor) {
      actor = createActor(loginMachine).start();
      this.actors.set(flow, actor);
    }
    return actor;
  }

  async start(flow: string, cmd: string, how = 'default'): Promise<void> {
    this.actor(flow).send({ type: 'START', how });
    await this.sessions.start(flow, cmd);
    for (const listener of this.starts) listener(flow, Date.now());
  }

  // `listener` is told of each login that starts (its flow and when), for what follows it to its end
  onStart(listener: (flow: string, at: number) => void): void {
    this.starts.push(listener);
  }

  async stop(flow: string): Promise<void> {
    this.actor(flow).send({ type: 'STOP' });
    await this.sessions.stop(flow);
  }

  // its screen showed the end of the login
  finished(flow: string): void {
    this.actor(flow).send({ type: 'FINISHED' });
  }

  // The sign-in link the session showed: the screen moves on once the login is done, the link stays until it ends.
  link(flow: string, onScreen: string): string {
    if (onScreen) this.actor(flow).send({ type: 'LINK', url: onScreen });
    return this.actors.get(flow)?.getSnapshot().context.link ?? '';
  }

  mode(flow: string): string {
    return this.actors.get(flow)?.getSnapshot().context.how ?? 'default';
  }

  phase(flow: string): 'idle' | 'running' | 'finished' {
    return this.actors.get(flow)?.getSnapshot().value ?? 'idle';
  }
}
