// Pull requests via the App: the open list, a review's starting facts, and publishing the result.
import { basename } from 'node:path';
import type { Ci, GithubUser, OpenPull } from '@agentlab/platform/companion';
import { DAY_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import { boxes } from './host.ts';
import { permalink, type Inline } from './report.ts';

const LIST = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest {
  number title url isDraft additions deletions createdAt updatedAt headRefOid
  author { login avatarUrl } repository { nameWithOwner }
  labels(first: 12) { nodes { name color } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } }`;

const THREADS = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  pullRequest(number: $number) { reviewThreads(first: 100) { nodes { id isResolved isOutdated path line
    comments(first: 30) { nodes { id author { login } body createdAt
      reactionGroups { content reactors { totalCount } } } } } }
    changedFiles files(first: 100) { nodes { path additions deletions changeType } } } } }`;
const CHANGE: Readonly<Record<string, string>> = {
  ADDED: 'added',
  DELETED: 'removed',
  RENAMED: 'renamed',
  COPIED: 'copied',
}; // else: modified

const CI: Readonly<Record<string, Ci>> = {
  SUCCESS: 'passing',
  FAILURE: 'failing',
  ERROR: 'failing',
  PENDING: 'running',
  EXPECTED: 'running',
};

// The PR a call acts on: facts() has these too.
export interface Target {
  repo: string;
  number: number;
  installation: number;
  url: string;
}

// A changed file as the review starts from it: no diff (the agent reads that from its own checkout).
export interface File {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface Comment {
  by: string;
  body: string;
}

export interface Thread {
  id: string;
  path: string;
  line: number | null;
  resolved: boolean;
  outdated: boolean;
  mine: boolean;
  up: number;
  down: number;
  first_comment: string | null;
  comments: Comment[];
}

// What a review starts from (facts).
export interface Facts {
  installation: number;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  state: string;
  draft: boolean;
  head: string;
  head_ref: string;
  fork: boolean;
  base: string;
  repo_id: number;
  base_ref: string;
  files: File[]; // the first 100
  changed: number; // every changed file
  threads: Thread[];
  bot: string;
}

export interface StackPull {
  number: number;
  open: boolean;
}

// --- GitHub's answers, as far as they are read ----------------------------------------------------------------------

interface Login {
  login?: string;
  avatarUrl?: string;
}

interface PullNode {
  number?: number;
  title: string;
  url: string;
  isDraft: boolean;
  additions: number;
  deletions: number;
  createdAt: string;
  updatedAt: string;
  headRefOid: string;
  author: Login | null;
  repository: { nameWithOwner: string };
  labels: { nodes: { name: string; color: string }[] };
  commits: { nodes: ({ commit?: { statusCheckRollup?: { state?: string } | null } | null } | null)[] };
}

interface PullJson {
  title: string;
  body?: string | null;
  html_url: string;
  user: { login: string };
  state: string;
  draft?: boolean;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { sha: string; ref: string; repo: { id: number } };
}

interface CommentNode {
  id: string;
  author?: { login?: string } | null;
  body: string;
  reactionGroups?: { content: string; reactors: { totalCount: number } }[] | null;
}

interface ThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: { nodes: CommentNode[] };
}

interface ThreadsJson {
  repository: {
    pullRequest: {
      reviewThreads: { nodes: ThreadNode[] };
      changedFiles: number;
      files: { nodes: { path: string; additions: number; deletions: number; changeType: string }[] };
    };
  };
}

interface Sha {
  sha: string;
}

interface Entry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

interface Url {
  html_url?: string;
}

// Every open PR the App can see, newest activity first.
export async function openPulls(app: GitHub): Promise<OpenPull[]> {
  const out: OpenPull[] = [];
  for (const inst of await app.installations()) {
    const q = `is:pr is:open archived:false sort:updated-desc user:${inst.account}`;
    const found = await app.graphql<{ search: { nodes: (PullNode | null)[] } }>(LIST, inst.id, { q });
    for (const n of found.search.nodes) {
      if (!n?.number) continue;
      const rollup = n.commits.nodes[0]?.commit?.statusCheckRollup ?? {};
      const author = n.author ?? {};
      out.push({
        id: `${n.repository.nameWithOwner}#${n.number}`,
        repo: n.repository.nameWithOwner,
        number: n.number,
        title: n.title,
        url: n.url,
        draft: n.isDraft,
        author: author.login ?? 'ghost',
        avatar: author.avatarUrl ?? '',
        labels: n.labels.nodes.map((lb) => ({ name: lb.name, color: lb.color })),
        additions: n.additions,
        deletions: n.deletions,
        created: n.createdAt,
        updated: n.updatedAt,
        head: n.headRefOid,
        ci: CI[rollup.state ?? ''] ?? '',
      });
    }
  }
  return out.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0));
}

function fold(s: string): string {
  return s.toLowerCase();
}

// Who can work on the repos with open PRs, and the PRs' authors, sorted; once per login.
export async function people(
  app: Pick<GitHub, 'assignees'>,
  pulls: readonly (Pick<OpenPull, 'repo' | 'author'> & { avatar?: string })[],
  repos = 20,
  cap = 300,
): Promise<GithubUser[]> {
  const found = new Map<string, GithubUser>();
  for (const p of pulls) {
    if (p.author === 'ghost' || p.author.endsWith('[bot]')) continue;
    if (!found.has(fold(p.author))) found.set(fold(p.author), { login: p.author, avatar: p.avatar ?? '' });
  }
  for (const repo of [...new Set(pulls.map((p) => p.repo))].slice(0, repos)) {
    let users: GithubUser[];
    try {
      users = await app.assignees(repo, cap);
    } catch (error) {
      if (error instanceof GitHubError) continue; // e.g. the App may not read members here
      throw error;
    }
    for (const u of users) if (!found.has(fold(u.login))) found.set(fold(u.login), u);
  }
  const sorted = [...found.values()].sort((a, b) =>
    fold(a.login) < fold(b.login) ? -1 : fold(a.login) > fold(b.login) ? 1 : 0,
  );
  return sorted.slice(0, cap);
}

async function installed(app: GitHub, repo: string): Promise<number> {
  const inst = await app.installationFor(repo);
  if (inst === null)
    throw new GitHubError({ status: 404, detail: `the App is not installed on ${repo.split('/')[0]}` });
  return inst;
}

// A stack's PRs in GitHub's order, bottom (next to its base) first.
export async function stack(app: GitHub, repo: string, number: number): Promise<StackPull[]> {
  const inst = await installed(app, repo);
  const found = await app.call<{ pull_requests?: { number: number; state?: string }[] }>(
    'GET',
    `/repos/${repo}/stacks/${number}`,
    undefined,
    { installation: inst },
  );
  return (found.pull_requests ?? []).map((p) => ({ number: Number(p.number), open: p.state === 'open' }));
}

function thread(t: ThreadNode, bot: string): Thread {
  const comments = t.comments.nodes;
  const first = comments[0];
  const reactions = new Map((first?.reactionGroups ?? []).map((g) => [g.content, g.reactors.totalCount]));
  const login = first?.author?.login ?? '';
  return {
    id: t.id,
    path: t.path,
    line: t.line,
    resolved: t.isResolved,
    outdated: t.isOutdated,
    mine: (login.endsWith('[bot]') ? login.slice(0, -5) : login) === bot,
    up: reactions.get('THUMBS_UP') ?? 0,
    down: reactions.get('THUMBS_DOWN') ?? 0,
    first_comment: first?.id ?? null,
    comments: comments.map((c) => ({ by: c.author?.login ?? 'ghost', body: c.body })),
  };
}

// What a review starts from: the PR, a summary of its changed files, and its review threads. Two small reads: never
// the whole diff (one PR's can be megabytes), which the agent reads from its own checkout.
export async function facts(app: GitHub, repo: string, number: number): Promise<Facts> {
  const inst = await installed(app, repo);
  const pr = await app.call<PullJson>('GET', `/repos/${repo}/pulls/${number}`, undefined, { installation: inst });
  const cut = repo.indexOf('/');
  const read = await app.graphql<ThreadsJson>(THREADS, inst, {
    owner: repo.slice(0, cut),
    name: repo.slice(cut + 1),
    number: Math.trunc(number),
  });
  const threads = read.repository.pullRequest;
  const bot = await app.slug();
  return {
    installation: inst,
    repo,
    number: Math.trunc(number),
    title: pr.title,
    body: pr.body || '',
    url: pr.html_url,
    author: pr.user.login,
    state: pr.state,
    draft: pr.draft ?? false,
    head: pr.head.sha,
    head_ref: pr.head.ref,
    fork: pr.head.repo?.full_name !== repo,
    base: pr.base.sha,
    repo_id: pr.base.repo.id,
    base_ref: pr.base.ref,
    files: threads.files.nodes.map((f) => ({
      path: f.path,
      status: CHANGE[f.changeType] ?? 'modified',
      additions: f.additions,
      deletions: f.deletions,
    })),
    changed: threads.changedFiles,
    threads: threads.reviewThreads.nodes.map((t) => thread(t, bot)),
    bot,
  };
}

// The PR's diff as text for a model to read; null when it is longer than `cap` characters (reading stops there).
export async function diffText(app: GitHub, f: Target, cap: number): Promise<string | null> {
  const parts: string[] = [];
  let size = 0;
  for (let page = 1; ; page++) {
    const got = await app.call<{ filename: string; patch?: string }[]>(
      'GET',
      `/repos/${f.repo}/pulls/${f.number}/files?per_page=100&page=${page}`,
      undefined,
      { installation: f.installation },
    );
    for (const x of got) {
      const part = `--- ${x.filename}\n${x.patch ?? '(no text diff)'}\n`;
      size += part.length;
      if (size > cap) return null;
      parts.push(part);
    }
    if (got.length < 100) return parts.join('\n');
  }
}

// {path: diff} of just the commented files (where comments can sit, and the hub's excerpts); a page at a time,
// stopping once all are found, and the rest of the diff isn't kept.
export async function patches(app: GitHub, f: Target, paths: ReadonlySet<string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let page = 1; [...paths].some((p) => !(p in out)); page++) {
    const got = await app.call<{ filename: string; patch?: string }[]>(
      'GET',
      `/repos/${f.repo}/pulls/${f.number}/files?per_page=100&page=${page}`,
      undefined,
      { installation: f.installation },
    );
    if (!got.length) break;
    for (const x of got) if (paths.has(x.filename)) out[x.filename] = x.patch || '';
  }
  return out;
}

// Post one comment-only review on `head`, retrying with unplaceable comments moved to the body; returns its URL and how
// many comments moved into the body.
export async function postReview(
  app: GitHub,
  f: Target,
  head: string,
  body: string,
  comments: Inline[],
): Promise<{ url: string; moved: number }> {
  const path = `/repos/${f.repo}/pulls/${f.number}/reviews`;
  const payload = { commit_id: head, event: 'COMMENT', body, comments };
  let r: Url;
  let movedCount = 0;
  try {
    r = await app.call<Url>('POST', path, payload, { installation: f.installation });
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 422 || !comments.length) throw error;
    const moved = comments.map((c) => (c.body.split('\n```suggestion')[0] ?? '') + `\n\n${permalink(f.repo, head, c)}`);
    const again = { ...payload, body: [...moved, body].filter(Boolean).join('\n\n---\n\n'), comments: [] };
    r = await app.call<Url>('POST', path, again, { installation: f.installation });
    movedCount = comments.length;
  }
  return { url: r.html_url ?? f.url, moved: movedCount };
}

// One sentence of a review the App posted earlier, by its URL, replaced where it still stands.
export async function amendReview(app: GitHub, f: Target, url: string, from: string, to: string): Promise<void> {
  const id = /#pullrequestreview-(\d+)$/.exec(url)?.[1];
  if (!id) return;
  const path = `/repos/${f.repo}/pulls/${f.number}/reviews/${id}`;
  const on = { installation: f.installation };
  const { body = '' } = await app.call<{ body?: string }>('GET', path, undefined, on);
  if (body.includes(from)) await app.call('PUT', path, { body: body.replace(from, () => to) }, on);
}

interface Submitted {
  user?: { login?: string } | null;
  commit_id?: string;
  submitted_at?: string | null;
  html_url?: string;
}

// The URL of a review the App posted on `head` at or after `since` (epoch ms), or null: what a resumed publish looks for
// before it posts again; `but`: one it posted earlier in the same run.
export async function postedSince(
  app: GitHub,
  f: Target,
  head: string,
  since: number,
  but = '',
): Promise<string | null> {
  const bot = `${await app.slug()}[bot]`;
  const all = await app.pages<Submitted>(`/repos/${f.repo}/pulls/${f.number}/reviews`, f.installation);
  const found = all.find(
    (x) =>
      x.user?.login === bot &&
      x.commit_id === head &&
      Date.parse(x.submitted_at ?? '') >= since &&
      (!but || x.html_url !== but),
  );
  return found ? (found.html_url ?? f.url) : null;
}

export async function thumbsUp(app: GitHub, f: Target): Promise<void> {
  const path = `/repos/${f.repo}/issues/${f.number}/reactions`;
  await app.call('POST', path, { content: '+1' }, { installation: f.installation });
}

// Reply to one of the companion's own threads and resolve it.
export async function closeThread(app: GitHub, f: Target, threadId: string, note: string): Promise<void> {
  await app.graphql(
    `mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input:
           {pullRequestReviewThreadId: $id, body: $body}) { clientMutationId } }`,
    f.installation,
    { id: threadId, body: note },
  );
  await app.graphql(
    'mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { clientMutationId } }',
    f.installation,
    { id: threadId },
  );
}

// Rewrite one of the companion's own review comments in place.
export async function updateComment(app: GitHub, f: Target, commentId: string, body: string): Promise<void> {
  await app.graphql(
    `mutation($id: ID!, $body: String!) { updatePullRequestReviewComment(input:
           {pullRequestReviewCommentId: $id, body: $body}) { clientMutationId } }`,
    f.installation,
    { id: commentId, body },
  );
}

export const EVIDENCE_BRANCH = 'main';
export const KEEP_DAYS = 60;
const MOVED_MAX = 8; // commits tried when other reviews move the branch in between

// The evidence branch head; seeds an empty repo with a README (the Git Data API needs a first commit).
async function evidenceHead(app: GitHub, evidence: string, inst: number): Promise<string> {
  const ref = `/repos/${evidence}/git/ref/heads/${EVIDENCE_BRANCH}`;
  try {
    return (await app.call<{ object: Sha }>('GET', ref, undefined, { installation: inst })).object.sha;
  } catch (error) {
    if (!(error instanceof GitHubError) || ![404, 409].includes(error.status)) throw error;
  }
  const readme =
    'QA screenshots posted with pull request reviews, by repository/pr-number/run-time. Pruned automatically.\n';
  try {
    const seed = {
      message: 'Start the QA evidence',
      content: Buffer.from(readme).toString('base64'),
      branch: EVIDENCE_BRANCH,
    };
    const r = await app.call<{ commit: Sha }>('PUT', `/repos/${evidence}/contents/README.md`, seed, {
      installation: inst,
    });
    return r.commit.sha;
  } catch (error) {
    // 422: another writer made the first commit
    if (!(error instanceof GitHubError) || error.status !== 422) throw error;
  }
  return (await app.call<{ object: Sha }>('GET', ref, undefined, { installation: inst })).object.sha;
}

async function treeOf(app: GitHub, evidence: string, commit: string, inst: number): Promise<string> {
  const c = await app.call<{ tree: Sha }>('GET', `/repos/${evidence}/git/commits/${commit}`, undefined, {
    installation: inst,
  });
  return c.tree.sha;
}

// Commit `tree` on top of the evidence branch. Reviews that end together write to it at once: GitHub refuses a commit whose
// parent is no longer the head, so it is made again on the new head.
async function commitOnHead(app: GitHub, evidence: string, inst: number, tree: Entry[], message: string) {
  const on = { installation: inst };
  for (let tried = 1; ; tried += 1) {
    const head = await evidenceHead(app, evidence, inst);
    const base = await treeOf(app, evidence, head, inst);
    const made = await app.call<Sha>('POST', `/repos/${evidence}/git/trees`, { tree, base_tree: base }, on);
    const body = { message, tree: made.sha, parents: [head] };
    const commit = (await app.call<Sha>('POST', `/repos/${evidence}/git/commits`, body, on)).sha;
    try {
      await app.call('PATCH', `/repos/${evidence}/git/refs/heads/${EVIDENCE_BRANCH}`, { sha: commit }, on);
      return commit;
    } catch (error) {
      const moved = error instanceof GitHubError && error.status === 422 && /fast.forward/i.test(error.detail);
      if (!moved || tried === MOVED_MAX) throw error;
    }
  }
}

// Commit screenshots to the `evidence` repo (never the product repo); returns {file name: commit-pinned raw url}.
export async function uploadImages(
  app: GitHub,
  evidence: string,
  f: Target,
  paths: readonly string[],
  folder: string,
): Promise<Record<string, string>> {
  const inst = await app.installationFor(evidence);
  if (inst === null) throw new GitHubError({ status: 404, detail: `the App is not installed on ${evidence}` });
  const on = { installation: inst };
  await evidenceHead(app, evidence, inst); // an empty repo takes no blobs: its first commit is made before them
  const tree: Entry[] = [];
  for (const p of paths) {
    const content = boxes.base64(p);
    const blob = await app.call<Sha>('POST', `/repos/${evidence}/git/blobs`, { content, encoding: 'base64' }, on);
    tree.push({ path: `${folder}/${basename(p)}`, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const commit = await commitOnHead(app, evidence, inst, tree, `QA evidence for ${f.repo}#${f.number}`);
  return Object.fromEntries(
    tree.map((t) => [basename(t.path), `https://github.com/${evidence}/raw/${commit}/${t.path}`]),
  );
}

// The epoch seconds of the path's run-<epoch> folder (named by the QA agent); Infinity outside runs, so they are always kept.
function runTime(path: string): number {
  for (const part of path.split('/')) if (/^run-\d+$/.test(part)) return Number(part.slice(4));
  return Number.POSITIVE_INFINITY;
}

// Rewrite the evidence branch as one parentless commit without runs older than KEEP_DAYS; returns files dropped.
export async function pruneEvidence(app: GitHub, evidence: string, now: number): Promise<number> {
  const inst = await app.installationFor(evidence);
  if (inst === null) throw new GitHubError({ status: 404, detail: `the App is not installed on ${evidence}` });
  const on = { installation: inst };
  const head = await evidenceHead(app, evidence, inst);
  const base = await treeOf(app, evidence, head, inst);
  const listed = await app.call<{ tree: Entry[] }>(
    'GET',
    `/repos/${evidence}/git/trees/${base}?recursive=1`,
    undefined,
    on,
  );
  const cutoff = (now - KEEP_DAYS * DAY_MS) / SECOND_MS; // the run-<epoch seconds> folders' unit
  const blobs = listed.tree.filter((e) => e.type === 'blob');
  const kept = blobs.filter((e) => runTime(e.path) >= cutoff);
  if (kept.length === blobs.length) return 0;
  const entries = kept.map((e) => ({ path: e.path, mode: e.mode, type: 'blob', sha: e.sha }));
  const tree = (await app.call<Sha>('POST', `/repos/${evidence}/git/trees`, { tree: entries }, on)).sha;
  const message = `QA evidence of the last ${KEEP_DAYS} days`;
  const commit = (await app.call<Sha>('POST', `/repos/${evidence}/git/commits`, { message, tree, parents: [] }, on))
    .sha;
  await app.call('PATCH', `/repos/${evidence}/git/refs/heads/${EVIDENCE_BRANCH}`, { sha: commit, force: true }, on);
  return blobs.length - kept.length;
}

export const QA_MARK = '<!-- companion-qa-report -->';

// Create or edit (found by QA_MARK) the PR's single QA report comment; returns its URL.
export async function qaComment(app: GitHub, f: Target, body: string): Promise<string> {
  const text = `${QA_MARK}\n${body}`.slice(0, 65000);
  const bot = `${await app.slug()}[bot]`;
  const on = { installation: f.installation };
  const listed = await app.pages<{ id: number; user: { login: string }; body?: string | null }>(
    `/repos/${f.repo}/issues/${f.number}/comments`,
    f.installation,
    500,
  );
  const last = listed.findLast((c) => c.user.login === bot && (c.body ?? '').includes(QA_MARK));
  const r = last
    ? await app.call<Url>('PATCH', `/repos/${f.repo}/issues/comments/${last.id}`, { body: text }, on)
    : await app.call<Url>('POST', `/repos/${f.repo}/issues/${f.number}/comments`, { body: text }, on);
  return r.html_url ?? f.url;
}
