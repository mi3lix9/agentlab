// Publishing: a review's review.json becomes a GitHub review as the App, then is recorded: its threads settled, its QA report and
// screenshots posted, the card and the thread told, the PR's author told once per commit.
import { basename, extname, join } from 'node:path';
import type { Counts, Detail } from '@agentlab/platform/companion';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import { errorText, shortSha } from '@agentlab/platform/utils/text';
import * as triage from '@agentlab/platform/review/triage';
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { Json, Task } from '@/features/tasks/index.ts';
import { askers, batch, endedBatches, entryOfTask, verdictOf } from './batch.ts';
import { finish, posting, rerunOf } from './finish.ts';
import { noAppText } from './gate.ts';
import { boxes, config, COMP, conversations, later, keyOf, log, reviewOf, save, send, state, taskOf } from './host.ts';
import { resume, transition } from './lifecycle.ts';
import { app, now } from './lookup.ts';
import { tellAuthor, verdictFrom } from './posted.ts';
import { NOT_POSTED, postedNote } from './view.ts';
import { tell } from './tell.ts';
import { show, statusLine } from './card.ts';
import { record } from './record.ts';
import type { Early, Publish, ReviewEntry } from './shapes.ts';
import * as report from './report.ts';
import type { Finding, Severity } from './report.ts';
import * as pulls from './pulls.ts';
import type { Target, Thread } from './pulls.ts';

const HANDED_SLACK_MS = 60 * SECOND_MS; // GitHub's clock against ours, when looking for a review posted since the hand-over
const QA_RUNS = '**QA is still running**: its report follows.';
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// --- publishing: review.json -> GitHub as the App -----------------------------------------------------------------

const running = new Set<string>(); // review tasks whose publish runs in this process: a resume never starts a second beside it

// The entry that follows review task k: in a batch (live or ended) or a re-run's own.
function entryFor(k: string): ReviewEntry | null {
  return entryOfTask(k) ?? (state.review_reruns ?? []).find((x) => x.task === k) ?? null;
}

// A review's review.json, taken by the outbox in the pass: its entry is handed, then published in the background (a GitHub
// call takes seconds, a review with QA dozens), its end left alone (settle, followReruns) until it is recorded.
export function handOver(task: Task, box: string, data: Json): void {
  const k = keyOf(task);
  const e = entryFor(k);
  const again = e?.state === 'approved' || e?.state === 'changes'; // a posted review re-run: posted again, no new phases
  if (e && !again) {
    const at = now(); // the hand-over's one moment: the step's time, and what the ladder's climbs sit just before
    reviewOf(task).handed = at;
    transition(e, 'handed', { actor: 'agent', note: 'its review.json was taken', at });
    save();
  }
  publish(task, box, data, again ? null : e);
}

const early = new Map<string, Promise<void>>(); // code findings being posted: the full hand-over waits for them

// A review's code.json: its code findings, posted while QA still runs, so nobody waits for QA to read them. The review goes
// on; its review.json has them again, whole, and posts only what this did not.
export function handCode(task: Task, box: string, data: Json): void {
  const k = keyOf(task);
  const work = Promise.resolve(early.get(k))
    .then(() => publishCode(task, box, data))
    .catch((error: unknown) => {
      // they are in review.json too: said there
      log.warn('posting the code findings early failed:', reviewOf(task).id, errorText(error));
    });
  early.set(k, work);
  later(`posting the code findings of ${reviewOf(task).id}`, () => work);
}

async function publishCode(task: Task, box: string, data: Json): Promise<void> {
  const r = reviewOf(task);
  const a = app();
  const head = r.head ?? '';
  if (!a || !head || earlyOf(task)) return;
  const f: Target = { repo: r.repo ?? '', number: r.number ?? 0, installation: r.installation ?? 0, url: r.url ?? '' };
  const findings = report.clean(data['findings']);
  const problems: string[] = [];
  const mine = openThreads(box);
  const verdicts = Array.isArray(data['threads']) ? (data['threads'] as unknown[]) : [];
  const standing = await settleThreads(a, f, head, verdicts, mine, problems);
  const said = new Set(verdicts.filter(isRecord).map((v) => str(v['id'])));
  const threads = Object.fromEntries(
    [...mine.keys()].filter((id) => said.has(id)).map((id) => [id, standing.get(id) ?? null]),
  );
  const done: Early = { head, url: '', summary: '', comments: 0, findings: [], threads };
  r.early = done; // the threads are settled whatever becomes of the rest
  save();
  if (findings.length) {
    const commented = new Set(findings.filter((x) => x.path).map((x) => x.path));
    const files = Object.entries(await pulls.patches(a, f, commented)).map(([path, patch]) => ({ path, patch }));
    const [body, inline] = report.build(findings, files, r.repo ?? '', head, QA_RUNS);
    const made = await pulls.postReview(a, f, head, body, inline);
    done.url = made.url;
    done.comments = inline.length - made.moved;
    done.findings = findings.map(({ path, title }) => ({ path, title }));
  }
  done.summary = report.summary(findings, null, [...standing.values()]);
  save();
  const k = keyOf(task);
  record(k, 'posted', 'Code review posted, QA still runs', {
    actor: 'github',
    outcome: done.summary,
    link: done.url || (r.url ?? ''),
    data: { comments: done.comments },
  });
  await show();
  const e = entryFor(k);
  for (const x of askers(e ?? {})) {
    if (e) await statusLine(e, x);
    if (done.url) {
      const md = `**Code review of [${r.id}](${done.url})**: ${done.summary}. QA is still running; its result follows.`;
      await tell(x.channel, x.thread, x.user, `Code review of ${r.id}`, md, null, k);
    }
  }
}

// What the review posted ahead of QA on the commit it is about; a re-run on another commit starts over.
function earlyOf(task: Task): Early | null {
  const r = reviewOf(task);
  return r.early && r.early.head === r.head ? r.early : null;
}

// The companion's own threads on the PR that were open when the review started.
function openThreads(box: string): Map<string, Thread> {
  return new Map(
    boxes
      .threads(box)
      .filter((th) => th.mine && !th.resolved)
      .map((th) => [th.id, th]),
  );
}

// Publish in the background; a failure that is not GitHub's ends the review failed, recorded.
function publish(task: Task, box: string, data: Json, e: ReviewEntry | null, already = ''): void {
  const k = keyOf(task);
  running.add(k);
  later(`publishing the review of ${reviewOf(task).id}`, async () => {
    try {
      if (e) transition(e, 'publishing', { actor: 'system' });
      await publishReview(task, box, data, already);
    } catch (error) {
      log.warn('publishing a review failed:', reviewOf(task).id, errorText(error));
      record(k, 'publish_failed', 'Posting the review failed', {
        actor: 'system',
        outcome: errorText(error).slice(0, 300),
        ok: false,
      });
      if (e && !verdictOf(e))
        await finish(e, 'failed', `The review could not be posted: ${errorText(error).slice(0, 200)}`);
    } finally {
      running.delete(k);
    }
  });
}

// The files in a review's outbox; none when the folder is gone.
function namesOf(box: string): string[] {
  try {
    return boxes.names(box);
  } catch {
    return [];
  }
}

// Reviews handed over or being posted when the companion went away are posted again from their taken review file.
export async function resumePublishing(): Promise<void> {
  const entries = [batch(), ...endedBatches()].flatMap((b) => b?.prs ?? []);
  for (const e of [...entries, ...(state.review_reruns ?? [])]) {
    const k = e.task ?? '';
    const task = taskOf(k);
    if (!task || !posting(e) || running.has(k)) continue;
    const box = join(config.FILES, 'outbox', task.outbox);
    const file = namesOf(box)
      .filter((n) => /^review-\d+\.json$/.test(n))
      .sort()
      .at(-1);
    const text = file ? boxes.report(join(box, file)) : null;
    const data = parse(text);
    resume(e, 'posting it again from its review file');
    if (!data) {
      await finish(e, 'failed', 'The review could not be posted: its review file is gone');
      continue;
    }
    const already = await postedBefore(task);
    if (already) {
      record(k, 'resumed', 'The review was already on GitHub: not posted again', {
        actor: 'system',
        outcome: 'resumed: already posted',
        link: already,
      });
    }
    publish(task, box, data, e, already);
  }
}

// The URL of the review the App posted for this publish before the companion went away ('' when none: GitHub can't say, or
// it was not posted). A review at the same head from before the hand-over is another review's.
async function postedBefore(task: Task): Promise<string> {
  const a = app();
  const r = reviewOf(task);
  if (!a || !r.head) return '';
  const f: Target = { repo: r.repo ?? '', number: r.number ?? 0, installation: r.installation ?? 0, url: r.url ?? '' };
  try {
    return (await pulls.postedSince(a, f, r.head, (r.handed ?? 0) - HANDED_SLACK_MS, r.early?.url)) ?? '';
  } catch (error) {
    if (error instanceof GitHubError) return '';
    throw error;
  }
}

// A review file's JSON object, or null.
function parse(text: string | null): Json | null {
  try {
    const v: unknown = text === null ? null : JSON.parse(text);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

// review.json -> GitHub as the App; then recorded. Failures are reported in the thread. `already`: the URL of the review a
// restart found on GitHub, so nothing is posted again: only what the companion keeps of it is recorded. Exported for tests.
export async function publishReview(task: Task, box: string, data: Json, already = ''): Promise<void> {
  const r = reviewOf(task);
  const ch = task.channel;
  const tts = task.thread_ts;
  const a = app();
  if (!a) {
    await send({
      source: 'notice',
      task: keyOf(task),
      to: 'you',
      title: 'Not posted',
      text: NOT_POSTED,
      ...(await conversations.aim(task, 'owner')),
      post: { md: `:warning: ${NOT_POSTED}` },
    });
    const own = entryFor(keyOf(task));
    record(keyOf(task), 'publish_failed', 'Not posted: the GitHub App is not set up', {
      actor: 'system',
      outcome: noAppText(),
      ok: false,
    });
    if (own && !verdictOf(own)) await finish(own, 'failed', 'The review is ready, but the GitHub App is not set up');
    return;
  }
  const head = r.head ?? ''; // the reviewed commit, not the PR's current head
  const f: Target = { repo: r.repo ?? '', number: r.number ?? 0, installation: r.installation ?? 0, url: r.url ?? '' };
  const findings = report.clean(data['findings']);
  const qa: Json = isRecord(data['qa']) ? data['qa'] : {};
  await early.get(keyOf(task));
  early.delete(keyOf(task));
  const before = earlyOf(task);
  const mine = new Map([...openThreads(box)].filter(([id]) => !(before && id in before.threads)));
  const posts = findings.filter((x) => !before?.findings.some((y) => y.path === x.path && y.title === x.title));
  const problems: string[] = [];
  let qaText = '';
  let qaUrl = '';
  const verdicts = Array.isArray(data['threads']) ? (data['threads'] as unknown[]) : [];
  const kept = Object.values(before?.threads ?? {}).filter((s) => s !== null);
  const standing = already ? [] : [...(await settleThreads(a, f, head, verdicts, mine, problems)).values(), ...kept];
  const held = standing.filter((s) => s === 'blocking').length;
  if (!already && ['pass', 'fail', 'partial'].includes(str(qa['verdict'])) && qa['report']) {
    const found = qaReport(box, qa['report']);
    if (found === null) problems.push('the QA report file is missing');
    else [qaUrl, qaText] = await postQa(a, f, box, found, problems);
  }
  if (qa['verdict'] === 'waiting' && !held && !findings.some((x) => x.severity === 'blocking'))
    problems.push('QA: it did not run, though nothing blocks');
  const limitation = str(data['limitation'] ?? '')
    .trim()
    .slice(0, 500);
  const advised = Math.trunc(Number(data['advised']));
  if (r.plan && advised > 0) r.plan = { ...r.plan, advised };
  const escalations = triage.escalationsOf(data['escalations']);
  if (r.plan && escalations.length) r.plan = { ...r.plan, escalations };
  const k = keyOf(task);
  // review.json carries no time for a climb: they happened before the hand-over, so they sit just before it in the trace
  const climbedAt = r.handed ? r.handed - 1 : now();
  // a resume after the post records no climb again: the first run did
  for (const x of already ? [] : escalations) {
    record(k, 'climbed', `Climbed to the ${x.to} tier`, {
      actor: x.by,
      outcome: x.reason,
      at: climbedAt,
      data: { to: x.to },
    });
  }
  if (advised > 0 && !already) {
    record(k, 'climbed', `The advisor was asked ${advised}×`, { actor: 'lead', at: climbedAt, data: { advised } });
  }
  const extra = report.closing(findings, limitation, qa['verdict'], qaUrl, r.plan ? triage.modelsLine(r.plan) : '');
  let url = '';
  let posted = true; // the review itself; trouble around it (screenshots, a thread) is said, not a failed send
  let inlineCount = 0;
  let movedCount = 0;
  let files: report.FilePatch[] = []; // the commented files' diffs only: where comments can sit, and the excerpts
  const commented = new Set(findings.filter((x) => x.path).map((x) => x.path));
  try {
    if (commented.size)
      files = Object.entries(await pulls.patches(a, f, commented)).map(([path, patch]) => ({ path, patch }));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`reading the commented files: ${error.message}`); // the findings still post, in the review's body
  }
  try {
    if (already) {
      url = already;
    } else if (posts.length || limitation) {
      const [body, inline] = report.build(posts, files, r.repo ?? '', head, extra);
      const made = await pulls.postReview(a, f, head, body, inline);
      url = made.url;
      movedCount = made.moved;
      inlineCount = inline.length - made.moved;
    } else if (before?.url) {
      url = before.url; // all of it is there already
    } else if (!held) {
      await pulls.thumbsUp(a, f); // a non-blocking finding left open doesn't hold the PR back
    }
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    posted = false;
    problems.push(`the review itself: ${error.message}`);
  }
  try {
    if (before?.url) await pulls.amendReview(a, f, before.url, QA_RUNS, report.qaEnd(qa['verdict'], qaUrl));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the QA result on the code review: ${error.message}`);
  }
  const summary = report.summary(findings, qa, standing);
  const link = url || qaUrl || (r.url ?? '');
  const note = postedNote(r.id ?? '', link, r.url ?? '', summary, problems);
  const counts: Counts = {
    findings: findings.length,
    blocking: findings.filter((x) => x.severity === 'blocking').length,
    open: standing.length,
    open_blocking: held,
    qa: str(qa['verdict'] ?? ''),
  };
  const detail = detailOf(r.repo ?? '', head, findings, files, qa, qaText, qaUrl, url);
  boxes.dropToken(box);
  const verdict = verdictFrom(counts);
  const said = summary + (problems.length ? ` · :warning: trouble with ${problems.join('; ')}` : '');
  const result: Publish = {
    ok: !problems.length,
    url: link,
    comments: inlineCount + (before?.comments ?? 0),
    moved: movedCount,
    problems: problems.map((p) => p.slice(0, 200)),
  };
  Object.assign(r, { published: head, summary, url: link, counts, detail, publish: result });
  record(
    k,
    result.ok ? 'posted' : 'publish_failed',
    result.ok ? 'Review posted on GitHub' : 'Review posted with trouble',
    {
      actor: 'github',
      outcome: result.ok ? summary : problems.join('; ').slice(0, 300),
      link,
      ok: result.ok,
      data: { comments: inlineCount, moved: movedCount },
    },
  );
  task.closed = note;
  const e = entryOfTask(k);
  const rerun = rerunOf(k); // a re-run from the thread after its batch ended: closed here either way
  const asked = new Set(askers(e ?? {}).map((x) => x.user));
  // the review is on GitHub and kept: a step after that going wrong is recorded as that step, never as the post failing
  let step = 'closing the review';
  try {
    if (e) {
      e.counts = counts;
      await finish(e, verdict, said, link);
    } else {
      const own = rerun ?? { id: r.id ?? '', url: r.url ?? '', title: r.title ?? '', task: k };
      await finish(own, verdict, said, link, [ch, tts]);
    }
    step = 'recording it as sent';
    COMP.sent({
      source: 'review',
      task: k,
      to: r.id ?? '',
      title: `Review of ${r.id}: ${summary}`,
      text: said,
      link,
      ok: posted,
    });
    step = 'telling the author';
    await tellAuthor(r, verdict, link, asked);
  } catch (error) {
    log.warn(`a review was posted, but ${step} failed:`, r.id, errorText(error));
    record(k, 'publish_failed', `Review posted, but ${step} failed`, {
      actor: 'system',
      outcome: errorText(error).slice(0, 300),
      link,
      ok: false,
      data: { step },
    });
    if (e && !verdictOf(e)) await finish(e, verdict, said, link);
  }
  save();
}

const MAX_SHOWN = 20; // findings in the hub's short review; GitHub has them all

// The short review the hub shows when a PR is opened: each finding with the few diff lines it sits on.
function detailOf(
  repo: string,
  head: string,
  findings: Finding[],
  files: report.FilePatch[],
  qa: Json,
  qaText: string,
  qaUrl: string,
  reviewUrl: string,
): Detail {
  const diff = new Map(files.map((x) => [x.path, x.patch]));
  return {
    findings: findings.slice(0, MAX_SHOWN).map((x) => ({
      title: x.title,
      severity: x.severity,
      lane: x.lane,
      path: x.path,
      line: x.line,
      start_line: x.start_line,
      body: trim(x.body, 500),
      link: x.path ? report.permalink(repo, head, x) : '',
      excerpt: report.excerpt(diff.get(x.path) ?? '', x.line, x.start_line),
    })),
    qa: { verdict: str(qa['verdict'] ?? ''), text: trim(qaText, 800), url: qaUrl },
    review_url: reviewUrl,
  };
}

// At most `limit` characters, cut after a sentence if one ends late enough, else between words. Exported for tests.
export function trim(text: string | null | undefined, limit: number): string {
  const t = (text ?? '').trim();
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit - 2);
  const end = Math.max(...['. ', '.\n', '! ', '? '].map((c) => cut.lastIndexOf(c)));
  if (end > Math.floor(limit / 2)) return `${cut.slice(0, end + 1)} …`;
  const space = cut.search(/\s\S*$/);
  return `${space > -1 ? cut.slice(0, space) : cut} …`;
}

// Resolve or rewrite the companion's own earlier threads per the verdicts; returns the ones still open, with the
// severity each now has.
async function settleThreads(
  a: GitHub,
  f: Target,
  head: string,
  verdicts: unknown[],
  mine: Map<string, Thread>,
  problems: string[],
): Promise<Map<string, Severity>> {
  const standing = new Map(
    [...mine].map(([k, th]) => [k, report.severityOf(th.comments[0]?.body ?? '')] as [string, Severity]),
  );
  for (const th of verdicts) {
    if (!isRecord(th) || !mine.has(str(th['id']))) continue;
    const id = str(th['id']);
    const note = str(th['note'] ?? '')
      .trim()
      .slice(0, 1000);
    try {
      const first = mine.get(id)?.first_comment;
      if (th['action'] === 'fixed' || th['action'] === 'retract') {
        const lead = th['action'] === 'fixed' ? `Fixed in \`${shortSha(head)}\`: ` : 'Retracting this: ';
        await pulls.closeThread(a, f, id, lead + note);
        standing.delete(id);
      } else if (th['action'] === 'update' && first) {
        const [found] = report.clean([th['finding'] ?? {}]);
        if (found) {
          await pulls.updateComment(a, f, first, `${report.header(found)}\n\n${found.body}`);
          standing.set(id, found.severity);
        }
      }
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`an earlier thread: ${error.message}`);
    }
  }
  return standing;
}

// The QA report's text, or null when the file is missing.
function qaReport(box: string, name: unknown): string | null {
  return boxes.report(join(box, basename(str(name))));
}

// Post the QA report comment with its screenshots uploaded to the evidence repository; returns [url, body].
async function postQa(a: GitHub, f: Target, box: string, text: string, problems: string[]): Promise<[string, string]> {
  const local = boxes
    .names(box)
    .sort()
    .filter((n) => IMAGES.has(extname(n).toLowerCase()) && report.mentions(text, n));
  let urls: Record<string, string> = {};
  const evidence = config.evidenceRepo();
  if (local.length && !evidence) {
    problems.push(`${local.length} screenshots (no QA screenshots repository is set on the hub)`);
  } else if (local.length) {
    try {
      const folder = `${f.repo}/pr-${f.number}/run-${basename(box).split('-').at(-1)}`;
      urls = await pulls.uploadImages(
        a,
        evidence,
        f,
        local.map((n) => join(box, n)),
        folder,
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`${local.length} screenshots (could not store them in ${evidence}: ${error.message})`);
    }
  }
  const body = report.qaBody(
    text,
    urls,
    local.filter((n) => !(n in urls)),
  );
  try {
    return [await pulls.qaComment(a, f, body), body];
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the QA report: ${error.message}`);
    return ['', body];
  }
}
