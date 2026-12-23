// What re-running a command as root looks like: the command line sudo gets, how a word is quoted, what is said when sudo
// cannot be used.
import { Effect } from 'effect';
import { resolve } from 'node:path';
import { LAUNCHER, Needs, type UtilApi } from '@/core/util.ts';

// Set by the launcher, only when it ran as root for a sudo caller that can't be root anyway (it unsets what it was started
// with).
export const SUDO_LIMITED = 'AGENTLAB_SUDO_LIMITED';

// True when this is root running for a limited sudo caller (a rule that allows only the launcher): what the caller
// chooses must never become what root runs, writes into the config or mounts. Root without sudo and a caller with full
// sudo are not limited.
export const limitedSudo = (util: UtilApi): Effect.Effect<boolean> =>
  Effect.map(util.isRoot, (root) => root && process.env[SUDO_LIMITED] === '1');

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
      `(e.g. /etc/sudoers.d/agentctl: \`<user> ALL=(root) NOPASSWD: ${LAUNCHER} *\`; with a rule like that the ` +
      "checkout, the config and the folders above them must be root's and closed to writes by others, and sudo " +
      'keeps its default env_reset: no env_keep or SETENV for agentctl, since AGENTLAB_* variables steer what it runs as root)',
  );
  e.result = { needs: 'sudo', command: shown };
  return e;
}
