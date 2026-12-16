// What re-running a command as root looks like: the command line sudo gets, how a word is quoted, what is said when sudo
// cannot be used.
import { resolve } from 'node:path';
import { LAUNCHER, Needs } from '@/core/util.ts';

// shlex.quote: a word the shell reads back as it is.
export function quote(word: string): string {
  if (word && /^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'"'"'`)}'`;
}

// The same command again as root (--config made absolute, since sudo resets the environment); -n when nobody can type.
export function sudoCommand(config: string, argv: string[], interactive: boolean): string[] {
  const flags = interactive ? [] : ['-n'];
  return ['sudo', ...flags, LAUNCHER, '--config', resolve(config), ...argv];
}

export function needsSudo(shown: string, why: string): Needs {
  const e = new Needs(
    `${why}: run \`${shown}\` yourself, or allow passwordless sudo for agentctl ` +
      `(e.g. /etc/sudoers.d/agentctl: \`<user> ALL=(root) NOPASSWD: ${LAUNCHER} *\`)`,
  );
  e.result = { needs: 'sudo', command: shown };
  return e;
}
