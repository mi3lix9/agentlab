// `[updates] git_auth = "host-agent"`: the update fetches a private GitHub checkout with the host agent's own GitHub
// sign-in (gh's hosts.yml in its root-only home), so the machine needs no deploy key or token of its own.

// The environment variable the one-off credential helper reads the token from: never argv, never a file.
export const TOKEN_ENV = 'AGENTLAB_GIT_TOKEN';

const GITHUB_REMOTE =
  /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

// "owner/repo" of a github.com remote (https or ssh), else null.
export function githubRepo(url: string): string | null {
  const m = GITHUB_REMOTE.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// github.com's token in gh's hosts.yml (the active user's, or the one of the old single-user layout), else null.
export function ghToken(hostsYml: string | null): string | null {
  if (!hostsYml) return null;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(hostsYml);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const host = (parsed as Record<string, unknown>)['github.com'];
  if (!host || typeof host !== 'object') return null;
  const h = host as Record<string, unknown>;
  const users = h['users'] && typeof h['users'] === 'object' ? (h['users'] as Record<string, unknown>) : {};
  const user = typeof h['user'] === 'string' ? users[h['user']] : undefined;
  const userToken = user && typeof user === 'object' ? (user as Record<string, unknown>)['oauth_token'] : undefined;
  for (const t of [h['oauth_token'], userToken]) {
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return null;
}

// Why the update stops when the host agent can't give the token, and what to do.
export function hostAgentNotSignedIn(repo: string, enabled: boolean): string {
  return enabled
    ? `git_auth = "host-agent": the host agent is not signed in to GitHub, so ${repo} can't be fetched; an admin signs it in on the hub (Agents → host → Sign-ins), with read access to ${repo}`
    : `git_auth = "host-agent": the host agent is off, so ${repo} can't be fetched; set [host_agent] enabled = true, run agentctl apply, then an admin signs it in to GitHub on the hub (Agents → host → Sign-ins)`;
}

// git's arguments for fetching `branch` of `repo` into origin/<branch> with the token in TOKEN_ENV: the one-off helper
// replaces any configured one, so nothing is stored.
export function fetchArgs(repo: string, branch: string): string[] {
  return [
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=!f() { echo username=x-access-token; echo "password=$${TOKEN_ENV}"; }; f`,
    'fetch',
    '--quiet',
    `https://github.com/${repo}.git`,
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}
