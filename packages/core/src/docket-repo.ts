// A board's (or a project's) repository setting as an agent's workspace has it. The setting names a repository by its
// workspace folder (acme-app), its path there (/workspace/acme-app), its GitHub owner/name
// (example/app) or GitHub URL, which is matched against each folder's origin remote.
import { z } from 'zod';

export const WorkspaceRepo = z.object({
  folder: z.string(),
  github: z.string(), // its origin's owner/name on GitHub ('' : none there)
});
export type WorkspaceRepo = z.infer<typeof WorkspaceRepo>;

const GITHUB = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i;
const OWNER_NAME = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/;

// owner/name of a GitHub URL or remote (https, ssh, git@), '' when it is not one.
export function githubName(url: string): string {
  const m = GITHUB.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

// The folder the setting names, '' when none in `repos` is it.
export function repoFolder(setting: string, repos: readonly WorkspaceRepo[]): string {
  const want = setting.trim().replace(/\/+$/, '');
  if (!want) return '';
  const folder = (name: string) => repos.find((r) => r.folder === name)?.folder ?? '';
  if (!want.includes('/')) return folder(want);
  if (want.startsWith('/')) return folder(want.split('/').pop() ?? '');
  const github = githubName(want) || (OWNER_NAME.test(want) ? want.replace(/\.git$/, '') : '');
  if (!github) return '';
  const same = repos.find((r) => r.github && r.github.toLowerCase() === github.toLowerCase());
  if (same) return same.folder;
  // a folder with no GitHub origin, by its name alone (as settings named them before origins were matched)
  const name = github.split('/').pop() ?? '';
  return repos.find((r) => r.folder === name && !r.github)?.folder ?? '';
}
