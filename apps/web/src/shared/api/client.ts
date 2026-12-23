import { seenBuild } from '@/shared/utils/newVersion';
import { readsHeld, takeFirst } from './first';
import type { T3Agent } from '@/shared/utils/t3';
import type { AgentCompanions, Device, PairLink } from '@agentlab/core/accounts';
import type {
  Reply as DocketReply,
  Archived as DocketArchived,
  Board as DocketBoard,
  BoardKind as DocketBoardKind,
  Boards as DocketBoards,
  ClosedPage as DocketClosedPage,
  GrantOffer as DocketGrantOffer,
  Imported as DocketImported,
  Inbox as DocketInbox,
  Issue as DocketIssue,
  LinearTeam as DocketLinearTeam,
  Tools as DocketTools,
  Uploaded as DocketUploaded,
} from '@agentlab/core/docket';
import type { ActivityPage, Found, Nav, NowBoard, Overview } from '@agentlab/core/hub';
import type {
  AccountsPage,
  AgentNudge as Nudge,
  AgentPage,
  Agents,
  FailedChat,
  PausedChat,
  WatchesPage,
} from '@agentlab/core/hub-agents';
import type {
  CasePage,
  Companion,
  CompanionSecrets,
  Instructions,
  Routing,
  RoutingTry,
  SentPage,
  Task,
  TaskPage,
  TaskQuery,
  VacationPage,
} from '@agentlab/core/hub-companions';
import type { ActivityFilter } from '@agentlab/core/hub-parts';
import type {
  ChannelsPage,
  Cleanup,
  ConfigFile,
  Configs,
  DisplaySettings,
  HubJob,
  JobsPage,
  Manage,
  Notifications,
  Secrets,
  Services,
  Storage,
  T3Desktop,
} from '@agentlab/core/hub-system';
import type { PeoplePage } from '@agentlab/core/hub-people';
import type { JobView } from '@agentlab/core/jobs';
import type { QaKits } from '@agentlab/core/qa-kits';

export class ApiError extends Error {
  readonly status: number;
  /** Docket's one-tap way past its refusal, when it has one. */
  readonly offer: DocketGrantOffer | undefined;

  constructor(message: string, status: number, offer?: DocketGrantOffer) {
    super(message);
    this.status = status;
    this.offer = offer;
  }
}

type Body = { error?: string; offer?: DocketGrantOffer } & Record<string, unknown>;

function failed(body: Body, status: number): ApiError {
  return new ApiError(body.error || `HTTP ${status}`, status, body.offer?.kind === 'grant' ? body.offer : undefined);
}

async function read<R>(r: Response): Promise<R> {
  seenBuild(r.headers.get('X-Hub-Build'));
  let body: Body = {};
  try {
    body = (await r.json()) as Body;
  } catch {
    /* non-JSON error page */
  }
  if (!r.ok || body.ok === false) throw failed(body, r.status);
  return body as R;
}

const request = async <R>(url: string, init?: RequestInit): Promise<R> => read<R>(await fetch(url, init));

/** A GET of a versioned answer, asked with the version already `known`: unchanged (304), it is `known` itself. */
async function versioned<R extends { version: string }>(url: string, known: R | undefined): Promise<R> {
  if (!known?.version) return request<R>(url);
  // the browser's own cache stays out of it, so the 304 reaches here
  const r = await fetch(url, { headers: { 'If-None-Match': `W/"${known.version}"` }, cache: 'no-store' });
  if (r.status !== 304) return read<R>(r);
  seenBuild(r.headers.get('X-Hub-Build'));
  return known;
}

/** POSTs a file's bytes, saying how far the upload is (0 to 1) as it goes; fetch can't tell upload progress. */
function upload<R>(url: string, file: Blob, onProgress?: (done: number) => void): Promise<R> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    // always bytes: Docket knows a file by them, and would read a text/plain or JSON body as text
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    });
    xhr.addEventListener('load', () => {
      seenBuild(xhr.getResponseHeader('X-Hub-Build'));
      let body: Body = {};
      try {
        body = JSON.parse(xhr.responseText) as Body;
      } catch {
        /* non-JSON error page */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as R);
      else reject(failed(body, xhr.status));
    });
    xhr.addEventListener('error', () => {
      reject(new ApiError('The file did not reach the hub. Check the connection and try again.', 0));
    });
    xhr.send(file);
  });
}

/** GET an answer: the one sent inside the page when it has it, else the hub's now. */
export const get = async <R>(url: string): Promise<R> => {
  await readsHeld();
  const sent = takeFirst(url);
  return sent === undefined ? request<R>(url) : (sent as R);
};

/** POST a JSON action; resolves to the hub's word, '' when it said none. */
export async function postWord(url: string, body: Record<string, unknown> = {}): Promise<string> {
  const r = await request<{ message?: string }>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.message ?? '';
}

/** POST a JSON action; resolves to the toast text. */
export async function post(url: string, body: Record<string, unknown> = {}): Promise<string> {
  return (await postWord(url, body)) || 'Done';
}

/** POST and return the server's data instead of a toast text. */
export async function postFor<R>(url: string, body: Record<string, unknown> = {}): Promise<R> {
  const r = await request<{ message: R }>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.message;
}

const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

export const api = {
  nav: () => get<Nav>('/api/nav'),
  overview: () => get<Overview>('/api/overview'),
  now: () => get<NowBoard>('/api/now'),
  activity: (show: ActivityFilter, page: number) =>
    get<ActivityPage>(`/api/activity?${q({ show, page: String(page) })}`),
  search: (q: string) => get<{ results: Found[] }>(`/api/search?q=${encodeURIComponent(q)}`),
  agents: () => get<Agents>('/api/agents'),
  agent: (name: string) => get<AgentPage>(`/api/agents/${name}`),
  accounts: (name: string) => get<AccountsPage>(`/api/agents/${name}/accounts`),
  qaKits: (name: string) => get<QaKits>(`/api/agents/${name}/qa-kits`),
  envValue: (name: string, key: string) =>
    get<{ value: string | null }>(`/api/agents/${name}/accounts/env-value?${q({ k: key })}`),
  devices: (name: string) => get<{ devices: Device[] }>(`/api/agents/${name}/devices`),
  t3Apps: () => get<{ agents: T3Agent[] }>('/api/t3-apps'),
  nudges: (name: string) => get<{ nudges: Nudge[] }>(`/api/agents/${name}/nudges`),
  failedChats: (name: string) => get<{ chats: FailedChat[] }>(`/api/agents/${name}/failed`),
  watches: (name: string) => get<WatchesPage>(`/api/agents/${name}/watches`),
  pausedChats: (name: string) => get<{ chats: PausedChat[] }>(`/api/agents/${name}/paused`),
  pair: (name: string, kind: 'browser' | 'app', label = '') =>
    postFor<PairLink>(`/api/agents/${name}/pair`, { kind, label }),
  channels: () => get<ChannelsPage>('/api/channels'),
  people: (find: string) => get<PeoplePage>(`/api/people${find ? `?find=${encodeURIComponent(find)}` : ''}`),
  companion: (name: string) => get<Companion>(`/api/companions/${name}`),
  companionSecrets: (name: string) => get<CompanionSecrets>(`/api/companions/${name}/secrets`),
  companionVacation: (name: string) => get<VacationPage>(`/api/companions/${name}/vacation`),
  companionCases: (name: string, show: string, limit: number) =>
    get<CasePage>(`/api/companions/${name}/cases?show=${show}&limit=${limit}`),
  companionSent: (name: string) => get<SentPage>(`/api/companions/${name}/sent`),
  companionTasks: (name: string, f: TaskQuery) =>
    get<TaskPage>(
      `/api/companions/${name}/tasks?${q({ kind: f.kind, outcome: f.outcome, who: f.who, page: String(f.page), limit: String(f.limit), q: f.q ?? '' })}`,
    ),
  companionTask: (name: string, id: string) => get<Task>(`/api/companions/${name}/tasks/${encodeURIComponent(id)}`),
  companionSecretValue: (name: string, file: string) =>
    get<{ value: string }>(`/api/companions/${name}/secrets/value?${q({ file })}`),
  companionRouting: (name: string) => get<Routing>(`/api/companions/${name}/routing`),
  companionInstructions: (name: string) => get<Instructions>(`/api/companions/${name}/instructions`),
  companionRoutingTry: (name: string, example: Record<string, unknown>) =>
    postFor<RoutingTry>(`/api/companions/${name}/routing/try`, example),
  companionLogs: (name: string) => get<{ text: string; at: number }>(`/api/companions/${name}/logs`),
  services: () => get<Services>('/api/services'),
  logs: (name: string) => get<{ text: string; at: number }>(`/api/logs?${q({ name })}`),
  configs: () => get<Configs>('/api/configs'),
  config: (id: string) => get<ConfigFile>(`/api/config?${q({ id })}`),
  storage: () => get<Storage>('/api/storage'),
  cleanup: () => get<Cleanup>('/api/cleanup'),
  t3Desktop: () => get<T3Desktop>('/api/t3-frontend'),
  jobs: () => get<JobsPage>('/api/jobs'),
  job: (source: string, queue: string, id: string) =>
    get<{ job: HubJob; log: string[] }>(`/api/jobs/one?${q({ source, queue, id })}`),
  manage: () => get<Manage>('/api/manage'),
  jobLog: (id: string) => get<{ text: string }>(`/api/manage/jobs/${id}/log`),
  secrets: () => get<Secrets>('/api/secrets'),
  secretValue: (name: string) => get<{ value: string }>(`/api/secrets/value?${q({ name })}`),
  secretVersions: (name: string) => get<{ versions: string[] }>(`/api/secrets/versions?${q({ name })}`),
  notifications: () => get<Notifications>('/api/notifications'),
  display: () => get<DisplaySettings>('/api/display'),
  docketBoards: () => get<DocketBoards>('/api/docket/boards'),
  docketBoard: (board: string, known?: DocketBoard) => versioned(`/api/docket/board?${q({ board })}`, known),
  docketClosed: (board: string, before: string) => get<DocketClosedPage>(`/api/docket/closed?${q({ board, before })}`),
  // the file's bytes as the body; `issue` also links it to that issue
  docketUpload: (where: { board: string; issue?: string }, file: File, onProgress?: (done: number) => void) =>
    upload<DocketUploaded>(
      `/api/docket/upload?${q({ board: where.board, ...(where.issue ? { issue: where.issue } : {}), name: file.name.slice(0, 200) })}`,
      file,
      onProgress,
    ),
  docketIssue: (ref: string) => get<DocketIssue>(`/api/docket/issue?${q({ ref })}`),
  docketSearch: (board: string, words: string) =>
    get<{ ids: string[] }>(`/api/docket/search?${q({ board, q: words })}`),
  docketArchived: (board: string) => get<DocketArchived>(`/api/docket/archived?${q({ board })}`),
  docketInbox: () => get<DocketInbox>('/api/docket/inbox'),
  docketTools: () => get<DocketTools>('/api/docket/tools'),
  // one of Docket's changes (contracts' docket.ts names each one's path): its toast and the issue it changed
  docketAct: (path: string, body: Record<string, unknown>) =>
    request<DocketReply>(`/api/docket/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  // a Linear key not kept yet goes in a POST body only, never in an address
  docketLinearTeams: (key: string) =>
    request<{ teams: DocketLinearTeam[] }>('/api/docket/linear-teams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    }),
  docketLinearImport: (body: { key: string; team: string; kind: DocketBoardKind; name: string }) =>
    request<DocketImported>('/api/docket/linear-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  docketImportJob: (job: string) => get<{ job: JobView }>(`/api/docket/linear-import?${q({ job })}`),
  agentCompanions: (agent: string) => get<AgentCompanions>(`/api/agents/${agent}/companions`),
};
