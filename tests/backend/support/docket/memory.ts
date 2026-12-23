// What a Docket outside its deployment runs on, for the tests and the browser suite's throwaway service: a cluster of
// people and their agents, and a queue that records what would be queued.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { QueueError } from '@agentlab/platform/io/errors';
import type { JobView } from '@agentlab/core/jobs';
import { Effect, Layer } from 'effect';
import type { LinkOptions } from '#backend/src/features/agent-link/index.ts';
import type { Base } from '#backend/src/core/base.ts';
import type { DocketJobsApi, JobInfo } from '#backend/src/core/docket-jobs.ts';
import type { DispatchData, NotifyData } from '#backend/src/core/utils/docket-jobs.ts';
import { docketOf, type Edge } from '#backend/src/entry/docket.ts';
import { FilesConfig } from '#backend/src/features/files/index.ts';
import { LinearClient, LinearKeysService, type LinearApi } from '#backend/src/features/linear/index.ts';
import { ctxOf, type Ctx } from './ctx.ts';

// A Linear nobody set up: any call to it is a test's mistake.
const unplugged = new Proxy({} as LinearApi, {
  get: () => () => Effect.die(new Error('this world has no Linear')),
});

// Where the service keeps its files and Linear keys, and the Linear it reaches: folders that are never made (a test
// that writes there gives its own `files`) and no Linear.
export const bareEdge = (files = FilesConfig.layer('/nonexistent/docket-files')): Layer.Layer<Edge> =>
  Layer.mergeAll(
    files,
    LinearKeysService.layer('/nonexistent/docket-secrets'),
    Layer.succeed(LinearClient, { api: () => unplugged }),
  );

// Everything the service's layer holds over `base`, built as main builds it; `link`: how its links dial.
export function servicesFor(base: Base, jobs: DocketJobsApi, edge: Layer.Layer<Edge> = bareEdge(), link?: LinkOptions) {
  const settings = { link: link ?? { secrets: '' }, hub: 'http://hub.example.com:8081' };
  return Effect.runSync(Effect.scoped(Layer.build(docketOf(base, jobs, edge, settings))));
}

// The service's Ctx over `base`.
export function contextFor(base: Base, jobs: DocketJobsApi, edge: Layer.Layer<Edge> = bareEdge()): Ctx {
  return ctxOf(base, servicesFor(base, jobs, edge));
}

function agent(id: string, owner: string): ClusterJson['agents'][number] {
  return {
    id,
    owner,
    memory: '8g',
    cpus: 2,
    upstream: '',
    hostname: `agent-${id}`,
    image: '',
    publish: {},
    path: `/srv/agentlab/agents/${id}`,
    storage_unit: '',
    subnet: '10.70.1.0/24',
    pair_host: '',
    color: '',
  };
}

export function clusterOf(
  agents: [string, string][] = [
    ['sara', 'sara@example.com'],
    ['omar', 'omar@example.com'],
  ],
  admins: string[] = ['ada@example.com'],
  mode: ClusterJson['auth']['mode'] = 'tinyauth',
): ClusterJson {
  return {
    name: 'test',
    domain: 'example.com',
    timezone: 'UTC',
    data: '/srv/agentlab',
    deploy: 'compose',
    isolation: 'sysbox',
    wsl_autostart: false,
    wsl_disk_type: 'dynamic',
    auth: {
      mode,
      ingress: 'public',
      admins,
      admin_open_agents: false,
      allow_domains: [],
      cloudflare: { team: '', audience: '', network: '', require_warp: false, https: false },
      tinyauth: { domain: 'auth.example.com' },
      netbird: {
        management_url: 'https://api.netbird.io',
        address: '',
        port: 80,
        interface: 'wt0',
        users_group: '',
        admins_group: '',
        users: {},
      },
      hub_port: 0,
    },
    hub_domain: 'hub.example.com',
    publish_address: '',
    hub: {
      publish: 0,
      t3_frontend_port: 0,
      t3_frontend_https_port: 0,
      t3_frontend_warp: false,
      t3_frontend_warp_legacy: false,
      t3_frontend_version: '',
      extra_stacks: [],
      extra_secrets: { folder: '', map: '', label: '' },
    },
    coolify_domain: '',
    hooks_domain: '',
    publish_via_gate: false,
    access_log: false,
    pair_domain: '',
    short_host: '',
    short_host_set: false,
    agents: agents.map(([id, owner]) => agent(id, owner)),
    defaults: { memory: '8g', cpus: 2 },
    storage: {
      mode: 'shared',
      budget: '100g',
      pool_size: '',
      pool_image: '',
      person_size: '',
      host_reserve: '',
      filesystem: 'btrfs',
    },
    limits: {
      total_memory: '',
      host_reserve: '',
      service_memory: '',
      agent_pids: 0,
      throttle: { agent_gb: 0, pool_gb: 0, io_psi_max: 0 },
    },
    android: { enabled: false, system_image: '' },
    ios: { enabled: false, runtime: '' },
    gpu: { enabled: false },
    t3: { connect: false },
    backups: { enabled: false, keep_days: 7, time: '03:00', recipient: '' },
    alerts: { watchdog_log: '' },
    companions: [],
    companion_policy: { self_service: true, max_per_agent: 3 },
    channels: [],
    updates: {
      agentlab: 'off',
      time: '04:00',
      branch: 'main',
      agent_tools_hours: 6,
      wait_hours: 2,
      on_busy: 'defer',
      git_auth: 'none',
      deps: 'daily',
      signers_file: '',
    },
  };
}

type Queued<A> = Effect.Effect<A, QueueError>;

// What the service queued, in order; mergeOk jobs wait in `merges` until `runMerges` or an undo.
export class RecordedJobs implements DocketJobsApi {
  readonly dispatched: DispatchData[] = [];
  readonly notified: NotifyData[] = [];
  readonly merges = new Map<string, { by: string; delayMs: number }>();
  readonly pushed: { board: string; issue: string }[] = [];
  readonly scheduled = new Map<string, boolean>();
  readonly imports: { board: string; person: string }[] = [];
  readonly repairs: string[] = [];
  readonly stuckChecks: { runId: string; atMs: number }[] = [];
  readonly failed: JobInfo[] = [];
  readonly retried: string[] = [];
  readonly cancelled: { board: string; issues: string[]; by: string }[] = [];

  dispatch(data: DispatchData): Queued<void> {
    return Effect.sync(() => {
      this.dispatched.push(data);
    });
  }
  notify(data: NotifyData): Queued<void> {
    return Effect.sync(() => {
      this.notified.push(data);
    });
  }
  mergeOk(runId: string, by: string, delayMs: number): Queued<void> {
    return Effect.sync(() => {
      this.merges.set(runId, { by, delayMs });
    });
  }
  undoMerge(runId: string): Queued<boolean> {
    return Effect.sync(() => this.merges.delete(runId));
  }
  linearPush(board: string, issue: string): Queued<void> {
    return Effect.sync(() => {
      this.pushed.push({ board, issue });
    });
  }
  linearSchedule(board: string, on: boolean): Queued<void> {
    return Effect.sync(() => {
      this.scheduled.set(board, on);
    });
  }
  linearImport(board: string, person: string): Queued<string> {
    return Effect.sync(() => {
      this.imports.push({ board, person });
      return `import-${board}`;
    });
  }
  linearRepair(board: string): Queued<string> {
    return Effect.sync(() => {
      this.repairs.push(board);
      return `repair-${board}`;
    });
  }
  runStuck(runId: string, atMs: number): Queued<void> {
    return Effect.sync(() => {
      this.stuckChecks.push({ runId, atMs });
    });
  }
  ofIssue(issue: string): Queued<JobView[]> {
    return Effect.sync(() => this.failed.filter((j) => j.issue === issue).map((j) => j.view));
  }
  list(state?: JobInfo['view']['state']): Queued<JobInfo[]> {
    return Effect.sync(() => this.failed.filter((j) => !state || j.view.state === state));
  }
  find(id: string): Queued<JobInfo | undefined> {
    return Effect.sync(() => this.failed.find((j) => j.view.id === id));
  }
  retry(id: string): Queued<boolean> {
    return Effect.sync(() => {
      const known = this.failed.some((j) => j.view.id === id);
      if (known) this.retried.push(id);
      return known;
    });
  }
  dismiss(id: string): Queued<boolean> {
    return Effect.sync(() => {
      const at = this.failed.findIndex((j) => j.view.id === id);
      if (at >= 0) this.failed.splice(at, 1);
      return at >= 0;
    });
  }
  failedFor(agents: string[]): Queued<JobInfo[]> {
    return Effect.sync(() => this.failed.filter((j) => agents.includes(j.agent)));
  }
  cancelFor(board: string, issues: string[], by: string): Queued<number> {
    return Effect.sync(() => {
      this.cancelled.push({ board, issues: [...issues].sort(), by });
      return 0;
    });
  }

  calls(call: DispatchData['call']): DispatchData[] {
    return this.dispatched.filter((d) => d.call === call);
  }
}
