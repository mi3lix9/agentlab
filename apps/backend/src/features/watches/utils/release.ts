// Whether a PR is in production, model-free: its state and merge commit from GitHub, then the repository's production
// deploys (GitHub Deployments, an Actions workflow, Releases or tags through the agent's own GitHub sign-in, or a
// connected tool that lists deploys), newest first. A deploy counts when its commit contains the merge commit (GitHub
// compare: identical or ahead), so a deploy that ships several PRs counts; a newer one without it is a rollback.
import { shortSha } from '@agentlab/platform/utils/text';
import { fromIso, SECOND_MS } from '@agentlab/platform/utils/time';
import { checksOf, pulls, records as list, viewed } from '@/features/github/index.ts';
import { trustOf, type Mcp } from '@/features/connectors/index.ts';
import { at, parsed } from './read.ts';
import type { ReleaseSignal } from './spec.ts';

export type Gh = (args: string[]) => Promise<{ code: number; out: string }>;

export interface PrInfo {
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  mergeSha: string;
  files: string[];
  openedAt: number; // epoch ms
  mergedAt: number; // epoch ms, 0 unmerged
  review: '' | 'pending' | 'approved' | 'changes';
  checks: '' | 'pending' | 'passing' | 'failing';
  author: string; // its author's login
  draft: boolean;
  head: string; // its head commit
  mergedBy: string; // the login that merged it, '' when unmerged or unknown
}

export interface Deploy {
  sha: string;
  at: number; // epoch ms it finished
  label: string; // what it is, in words: "deployment 812 to production"
}

export type ReleaseSeen =
  | { kind: 'released'; at: number; label: string }
  | { kind: 'rolled_back'; at: number; label: string }
  | { kind: 'redeployed'; label: string }
  | { kind: 'waiting'; saw: string }; // what it last saw, for the card

const DEPLOYS = 8; // the newest deploys looked at
const RELEASES = 50; // releases listed to find one app's among them

async function api(gh: Gh, path: string): Promise<unknown> {
  const r = await gh(['api', '-H', 'Accept: application/vnd.github+json', path]);
  if (r.code) throw new Error(`GitHub refused ${path.split('?')[0] ?? path}: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out) as unknown;
}

const s = (v: unknown): string => (typeof v === 'string' ? v : '');

// GitHub's ISO times as epoch ms, 0 when it gave none.
const ms = (v: unknown): number => fromIso(s(v));

// A connected tool's deploy time, which the hand-over allows as ISO or an epoch number (seconds or ms by its size).
function deployedAt(v: unknown): number {
  if (typeof v === 'number') return v > 1e12 ? v : v * SECOND_MS;
  return ms(v);
}

const FIELDS = [
  'title',
  'url',
  'state',
  'mergeCommit',
  'files',
  'createdAt',
  'mergedAt',
  'reviewDecision',
  'statusCheckRollup',
  'author',
  'isDraft',
  'headRefOid',
  'mergedBy',
];

export async function prInfo(gh: Gh, repo: string, number: number): Promise<PrInfo> {
  const r = await gh(pulls.view({ repo, number }, FIELDS));
  if (r.code) throw new Error(`GitHub did not show ${repo}#${number}: ${r.out.slice(0, 200)}`);
  const got = viewed(r.out);
  if (!got) throw new Error(`GitHub's answer for ${repo}#${number} could not be read`);
  const checks = checksOf(got['statusCheckRollup']);
  const state = s(got['state']);
  const merge = got['mergeCommit'] as { oid?: unknown } | null;
  const decision = s(got['reviewDecision']);
  return {
    title: s(got['title']),
    url: s(got['url']),
    state: state === 'MERGED' || state === 'CLOSED' ? state : 'OPEN',
    mergeSha: s(merge?.oid),
    files: list(got['files']).map((f) => s(f['path'])),
    openedAt: ms(got['createdAt']),
    mergedAt: ms(got['mergedAt']),
    review:
      decision === 'APPROVED'
        ? 'approved'
        : decision === 'CHANGES_REQUESTED'
          ? 'changes'
          : decision === 'REVIEW_REQUIRED'
            ? 'pending'
            : '',
    checks: checks === 'running' ? 'pending' : checks,
    author: s((got['author'] as { login?: unknown } | null)?.login),
    draft: got['isDraft'] === true,
    head: s(got['headRefOid']),
    mergedBy: s((got['mergedBy'] as { login?: unknown } | null)?.login),
  };
}

// The PR's diff for the exploration, cut to `max` characters.
export async function prDiff(gh: Gh, repo: string, number: number, max = 60_000): Promise<string> {
  const r = await gh(pulls.diff({ repo, number }));
  if (r.code) return '';
  return r.out.length > max ? `${r.out.slice(0, max)}\n… (cut: the diff goes on)` : r.out;
}

// The repository's newest production deploys by its signal, newest first.
// The release signal names a connected tool code may not call (gone, not approved, or marked as changing things).
export class SignalRefused extends Error {}

// Whether the owner approved a connected tool for code to call (store.ts approvedTool).
export type Approved = (server: string, tool: string) => boolean;

export async function deploys(
  gh: Gh,
  mcp: Mcp,
  repo: string,
  signal: ReleaseSignal,
  approved: Approved,
): Promise<Deploy[]> {
  switch (signal.kind) {
    case 'github-deployment': {
      const env = encodeURIComponent(signal.environment);
      const found = list(await api(gh, `repos/${repo}/deployments?environment=${env}&per_page=${DEPLOYS}`));
      const out: Deploy[] = [];
      for (const d of found) {
        const statuses = list(await api(gh, `repos/${repo}/deployments/${String(d['id'])}/statuses?per_page=1`));
        const last = statuses[0];
        if (last && s(last['state']) === 'success') {
          out.push({
            sha: s(d['sha']),
            at: ms(last['created_at']),
            label: `deployment ${String(d['id'])} to ${signal.environment}`,
          });
        }
      }
      return out;
    }
    case 'workflow': {
      const wf = encodeURIComponent(signal.workflow);
      const branch = encodeURIComponent(signal.branch);
      const got = (await api(
        gh,
        `repos/${repo}/actions/workflows/${wf}/runs?branch=${branch}&status=success&per_page=${DEPLOYS}`,
      )) as {
        workflow_runs?: unknown;
      };
      return list(got.workflow_runs).map((r) => ({
        sha: s(r['head_sha']),
        at: ms(r['updated_at']),
        label: `${signal.workflow} run ${String(r['run_number'] ?? r['id'])}`,
      }));
    }
    case 'github-release': {
      // newest by when it was published: GitHub lists the one marked latest first, whatever came after it
      const found = list(await api(gh, `repos/${repo}/releases?per_page=${RELEASES}`))
        .filter((r) => r['draft'] !== true && r['prerelease'] !== true && s(r['tag_name']).startsWith(signal.prefix))
        .sort((a, b) => ms(b['published_at']) - ms(a['published_at']))
        .slice(0, DEPLOYS);
      const out: Deploy[] = [];
      for (const r of found) {
        const commit = (await api(gh, `repos/${repo}/commits/${encodeURIComponent(s(r['tag_name']))}`)) as {
          sha?: unknown;
        };
        out.push({ sha: s(commit.sha), at: ms(r['published_at']), label: `release ${s(r['tag_name'])}` });
      }
      return out;
    }
    case 'tag': {
      // newest by commit date (the REST tags list is in name order, so a busy repository's newest could be missed)
      const [owner, name] = repo.split('/');
      const r = await gh([
        'api',
        'graphql',
        '-f',
        `query=query($owner:String!,$name:String!,$prefix:String!){repository(owner:$owner,name:$name){refs(refPrefix:"refs/tags/",query:$prefix,first:${DEPLOYS},orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name target{...on Commit{oid committedDate} ...on Tag{target{...on Commit{oid committedDate}}}}}}}}`,
        '-f',
        `owner=${owner ?? ''}`,
        '-f',
        `name=${name ?? ''}`,
        '-f',
        `prefix=${signal.prefix}`,
      ]);
      if (r.code) throw new Error(`GitHub refused the tags of ${repo}: ${r.out.slice(0, 200)}`);
      const nodes = (JSON.parse(r.out) as { data?: { repository?: { refs?: { nodes?: unknown } } } }).data?.repository
        ?.refs?.nodes;
      return list(nodes)
        .filter((t) => s(t['name']).startsWith(signal.prefix))
        .map((t) => {
          const target = t['target'] as { oid?: unknown; committedDate?: unknown; target?: unknown } | undefined;
          const commit = (target?.oid ? target : target?.target) as
            { oid?: unknown; committedDate?: unknown } | undefined;
          return { sha: s(commit?.oid), at: ms(commit?.committedDate), label: `tag ${s(t['name'])}` };
        })
        .filter((d) => d.sha)
        .sort((a, b) => b.at - a.at);
    }
    case 'mcp': {
      // looked at on every poll: a tool its server now marks as one that changes things is never called
      const tool = (await mcp.tools(signal.server)).find((t) => t.name === signal.tool);
      const trust = tool ? trustOf(tool, approved(signal.server, signal.tool)) : 'missing';
      const { server, tool: name } = signal;
      if (trust === 'missing') throw new SignalRefused(`${server} has no tool ${name}`);
      if (trust === 'refused') throw new SignalRefused(`${server} marks ${name} as one that changes things`);
      if (trust === 'asks') throw new SignalRefused(`${server}/${name} is not approved`);
      const doc = parsed(await mcp.call(signal.server, signal.tool, signal.args));
      const rows = at(doc, signal.rows);
      return list(rows)
        .map((r) => ({ sha: s(at(r, signal.sha)), at: deployedAt(at(r, signal.at)), label: `${signal.server} deploy` }))
        .filter((d) => d.sha)
        .sort((a, b) => b.at - a.at);
    }
  }
}

// Whether the deployed commit contains the merge commit. GitHub not answering throws: only its "behind" or "diverged"
// says no (a rate limit is not a rollback).
export async function contains(gh: Gh, repo: string, merge: string, deployed: string): Promise<boolean> {
  if (!merge || !deployed) return false;
  if (merge === deployed) return true;
  const r = await gh(['api', `repos/${repo}/compare/${merge}...${deployed}`, '--jq', '.status']);
  const status = r.out.trim();
  if (r.code || !['identical', 'ahead', 'behind', 'diverged'].includes(status))
    throw new Error(`GitHub did not compare ${shortSha(deployed)} with the merge: ${r.out.slice(0, 200)}`);
  return status === 'identical' || status === 'ahead';
}

const RELEASE_LOOKBACK = 10; // deploys looked back through for the first one with the merge

// What production shows for the merge commit, given whether the watch already saw it released.
export async function releaseSeen(
  gh: Gh,
  mcp: Mcp,
  repo: string,
  signal: ReleaseSignal,
  merge: string,
  released: boolean,
  approved: Approved,
): Promise<ReleaseSeen> {
  const found = await deploys(gh, mcp, repo, signal, approved);
  const newest = found[0];
  if (!newest) return { kind: 'waiting', saw: 'no production deploy yet' };
  const has = await contains(gh, repo, merge, newest.sha);
  if (released) {
    return has
      ? { kind: 'redeployed', label: newest.label }
      : { kind: 'rolled_back', at: newest.at, label: newest.label };
  }
  if (has) {
    // live since the oldest deploy with it, not the newest: the window starts when production first ran it
    let first = newest;
    for (const older of found.slice(1, RELEASE_LOOKBACK)) {
      if (!(await contains(gh, repo, merge, older.sha))) break;
      first = older;
    }
    return { kind: 'released', at: first.at, label: first.label };
  }
  return { kind: 'waiting', saw: `newest is ${newest.label} (${shortSha(newest.sha)}), without it` };
}

// When the PR counts as live, in words for "I'll know it's live when …".
export function signalWords(signal: ReleaseSignal): string {
  switch (signal.kind) {
    case 'github-deployment':
      return `a GitHub deployment to ${signal.environment} succeeds`;
    case 'workflow':
      return `the ${signal.workflow} workflow succeeds on ${signal.branch}`;
    case 'github-release':
      return signal.prefix ? `a GitHub release tagged ${signal.prefix}… ships it` : 'a GitHub release ships it';
    case 'tag':
      return signal.prefix ? `a tag starting ${signal.prefix} ships it` : 'a new tag ships it';
    case 'mcp':
      return `${signal.server} lists a deploy with it`;
  }
}
