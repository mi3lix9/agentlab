import { useState, type ReactNode } from 'react';
import { useJobLog, useManage } from '@/shared/api/queries';
import { agentIdFromEmail, LABEL } from '@agentlab/core/name-rules';
import { emailKey } from '@agentlab/core/person-rules';
import type {
  Addresses,
  Manage as Data,
  ManagedAgent,
  ManageJob as Job,
  NetbirdLinks,
  PersonDisk,
} from '@agentlab/core/hub-system';
import { ago, dockerSize, duration, gb, pct, plural, toneFor } from '@/shared/utils/format';
import {
  useNow,
  AgentMark,
  BarButton,
  FormSheet,
  GlyphTile,
  OutputSheet,
  page,
  press,
  RowMenu,
  Screen,
  TextField,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';

const back = { label: 'System', to: '/system' };

type Opened =
  | { kind: 'add' }
  | { kind: 'disks' }
  | { kind: 'address' }
  | { kind: 'resize' | 'remove'; agent: ManagedAgent }
  | { kind: 'log'; job: Job }
  | null;

const live = (j: Job) => j.state === 'queued' || j.state === 'running';
/** The agent a change is about, read from its title ("Resize sara", "Add sara for …"). */
const jobAgent = (j: Job) => /^(?:Add|Resize|Remove) ([a-z0-9-]+)/.exec(j.title || '')?.[1];

const STATE: Record<ManagedAgent['state'], [string, 'ok' | 'warn' | 'bad']> = {
  up: ['Running', 'ok'],
  starting: ['Starting', 'warn'],
  down: ['Offline', 'bad'],
};

const slug = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32);

const field = (label: string, value: string, set: (v: string) => void, placeholder?: string, extra: object = {}) => (
  <TextField
    aria-label={label}
    value={value}
    placeholder={placeholder}
    autoCapitalize="off"
    autoCorrect="off"
    spellCheck={false}
    onChange={(e) => {
      set(e.target.value);
    }}
    {...extra}
  />
);

/** Add, resize and remove agents; each change sets up what it needs and shows its progress here. */
export default function Manage() {
  const read = useManage();
  const act = useAct();
  const [opened, setOpened] = useState<Opened>(null);
  const close = () => {
    setOpened(null);
  };
  const d = read.data;
  const add = (
    <BarButton
      icon="plus"
      label="Add agent"
      onClick={() => {
        setOpened({ kind: 'add' });
      }}
    />
  );
  if (!d)
    return (
      <Screen title="Manage agents" back={back} actions={add}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read agents">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const active = d.jobs.filter(live);
  const done = d.jobs.filter((j) => !live(j)).slice(0, 8);
  const up = d.agents.filter((a) => a.state === 'up').length;
  const jobFor = (id: string) => active.find((j) => jobAgent(j) === id);
  return (
    <Screen
      title="Manage agents"
      back={back}
      actions={d.watcher ? add : undefined}
      status={
        <Status tone={!d.watcher ? 'bad' : up === d.agents.length ? 'ok' : 'warn'} live={active.length > 0}>
          {!d.watcher
            ? 'Watcher not running'
            : active.length
              ? `${plural(active.length, 'change')} running`
              : `${up} of ${plural(d.agents.length, 'agent')} running`}
        </Status>
      }
    >
      {!d.watcher && (
        <Group footer="Changes start from agentlab-watch on this machine: start it there (sudo systemctl start agentlab-watch), or run agentctl doctor.">
          <Row icon={<GlyphTile icon="alert" tone="bad" />} title="This machine’s watcher isn’t running" />
        </Group>
      )}
      {active.length > 0 && (
        <Group header="In progress" footer="Changes run one at a time and carry on if you leave this page.">
          {active.map((j) => (
            <ActiveJob
              key={j.id}
              job={j}
              onLog={() => {
                setOpened({ kind: 'log', job: j });
              }}
            />
          ))}
        </Group>
      )}
      <Group
        header="Agents"
        footer={`New ones get ${d.defaults.memory ? dockerSize(d.defaults.memory) : '?'} memory and ${d.defaults.cpus ?? '?'} CPUs unless resized.`}
      >
        {d.agents.map((a) => {
          const job = jobFor(a.id);
          const [word, tone] = STATE[a.state];
          return (
            <Row
              key={a.id}
              icon={<AgentMark name={a.id} size="small" />}
              title={a.id}
              detail={
                job
                  ? job.title
                  : [
                      a.owner,
                      `${dockerSize(a.memory)}${a.customMemory ? '*' : ''}`,
                      `${a.cpus} CPU${a.cpus === 1 ? '' : 's'}${a.customCpus ? '*' : ''}`,
                      a.used ? `${gb(a.used)} stored` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
              }
              trailing={
                <>
                  <Status tone={job ? 'info' : tone} live={!!job}>
                    {job ? 'Changing' : word}
                  </Status>
                  <RowMenu
                    label={`${a.id}: actions`}
                    actions={[
                      {
                        label: 'Resize…',
                        icon: 'edit',
                        disabled: !d.watcher,
                        onSelect: () => {
                          setOpened({ kind: 'resize', agent: a });
                        },
                      },
                      {
                        label: 'Remove…',
                        icon: 'trash',
                        danger: true,
                        disabled: !d.watcher,
                        onSelect: () => {
                          setOpened({ kind: 'remove', agent: a });
                        },
                      },
                    ]}
                  />
                </>
              }
            />
          );
        })}
        <Row
          icon={<GlyphTile icon="plus" tone="accent" />}
          title="Add an agent"
          variant="action"
          disabled={!d.watcher}
          render={press(() => {
            setOpened({ kind: 'add' });
          })}
        />
      </Group>
      <Disks
        d={d}
        onEdit={() => {
          setOpened({ kind: 'disks' });
        }}
      />
      {d.address && (
        <Address
          a={d.address}
          disabled={!d.watcher}
          onEdit={() => {
            setOpened({ kind: 'address' });
          }}
        />
      )}
      {d.netbird && <NetbirdPeople n={d.netbird} />}
      {done.length > 0 && (
        <Group header="Recent changes">
          {done.map((j) => (
            <Row
              key={j.id}
              icon={<GlyphTile icon={j.ok ? 'check' : 'alert'} tone={j.ok ? 'ok' : 'bad'} />}
              title={j.title}
              detail={[
                j.started && j.finished ? `took ${duration(j.finished - j.started)}` : '',
                j.message && j.message !== 'Done.' ? j.message : '',
              ]
                .filter(Boolean)
                .join(' · ')}
              value={j.finished ? ago(j.finished) : undefined}
              chevron
              render={press(() => {
                setOpened({ kind: 'log', job: j });
              })}
            />
          ))}
          <Row icon={<GlyphTile icon="bolt" />} title="All jobs" chevron render={page('/jobs?where=host')} />
        </Group>
      )}
      <Group>
        <Row
          icon={<GlyphTile icon="archive" />}
          title="Reclaim space"
          variant="action"
          render={press(() => {
            void act(
              '/api/storage/cleanup',
              {},
              {
                confirm: {
                  title: 'Reclaim space in every agent?',
                  text: 'Unused Docker images and build caches, settled worktrees and duplicate package files go. Nothing anyone is working on is touched.',
                  confirm: 'Reclaim space',
                  danger: true,
                },
              },
            );
          })}
        />
      </Group>
      {opened?.kind === 'add' && <AddSheet d={d} onClose={close} />}
      {opened?.kind === 'resize' && <ResizeSheet agent={opened.agent} d={d} onClose={close} />}
      {opened?.kind === 'remove' && <RemoveSheet agent={opened.agent} onClose={close} />}
      {opened?.kind === 'disks' && <DisksSheet d={d} onClose={close} />}
      {opened?.kind === 'address' && d.address && <AddressSheet a={d.address} onClose={close} />}
      {opened?.kind === 'log' && <JobLog job={opened.job} onClose={close} />}
    </Screen>
  );
}

function ActiveJob({ job, onLog }: { job: Job; onLog: () => void }) {
  const now = useNow(1000);
  const running = job.state === 'running';
  const who = jobAgent(job);
  return (
    <Row
      icon={who ? <AgentMark name={who} size="small" /> : <GlyphTile icon="restart" tone="info" />}
      title={job.title}
      detail={[
        running ? `running ${duration(now - (job.started ?? now))}` : 'Waiting its turn',
        job.by && `by ${job.by}`,
      ]
        .filter(Boolean)
        .join(' · ')}
      trailing={
        <Status tone="info" live={running}>
          {running ? 'Running' : 'Queued'}
        </Status>
      }
      chevron
      render={press(onLog)}
    />
  );
}

function JobLog({ job, onClose }: { job: Job; onClose: () => void }) {
  const [open, setOpen] = useState(true);
  const { data } = useJobLog(job.id, live(job));
  return (
    <OutputSheet
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) onClose();
      }}
      title={job.title}
      meta={live(job) ? 'Following' : job.finished ? ago(job.finished) : undefined}
      text={data?.text || 'Starting…'}
      quiet={!data?.text}
    />
  );
}

const diskRow = (title: string, disk: { size: number; used: number }, detail?: string, icon?: ReactNode) => {
  const used = pct(disk.used, disk.size);
  return (
    <Row
      key={title}
      icon={icon ?? <GlyphTile icon="disk" tone={toneFor(used) === 'ok' ? undefined : toneFor(used)} />}
      title={title}
      detail={detail ?? `${gb(disk.used)} of ${gb(disk.size, 0)} used`}
      value={`${gb(disk.size - disk.used)} free`}
    />
  );
};

function Disks({ d, onEdit }: { d: Data; onEdit: () => void }) {
  const s = d.storage;
  if (s.mode === 'shared')
    return (
      <Group header="Storage" footer="Every agent shares one pool. Reclaim space clears what the agents can rebuild.">
        {s.pool ? diskRow('Agents pool', s.pool) : <Row icon={<GlyphTile icon="clock" />} title="No numbers yet" />}
      </Group>
    );
  const sizing =
    s.personSize === 'auto' ? `split evenly, keeping ${s.hostReserve} for this machine` : `${s.personSize} each`;
  return (
    <Group header="Disks" footer={`Each person’s agents share a disk of their own: ${sizing}.`}>
      {s.host && diskRow('This machine’s disk', s.host)}
      {s.people.map((p: PersonDisk) =>
        p.size ? (
          diskRow(
            p.email,
            { size: p.size, used: p.used ?? 0 },
            `${p.agents.join(', ')} · ${gb(p.used)} of ${gb(p.size, 0)}`,
          )
        ) : (
          <Row key={p.email} icon={<GlyphTile icon="alert" tone="warn" />} title={p.email} detail="Not mounted" />
        ),
      )}
      <Row title="Disk sizes…" variant="action" disabled={!d.watcher} render={press(onEdit)} />
    </Group>
  );
}

/** The short tailnet name links use, with the full name for a device that can't reach it. */
function Address({ a, disabled, onEdit }: { a: Addresses; disabled: boolean; onEdit: () => void }) {
  return (
    <Group
      header="Address"
      footer={
        a.short
          ? 'Links in the hub use this machine’s short tailnet name. Tap one to copy it.'
          : 'Links use the full tailnet name until the machine has a short one.'
      }
    >
      <Row
        icon={<GlyphTile icon="link" tone={a.short ? undefined : 'warn'} />}
        title={a.short ? a.hub : 'No short name'}
        detail={a.short ? (a.set ? 'Set by you' : 'Found on this machine') : 'None found; set one'}
        render={a.short ? press(() => void copyText(a.hub)) : undefined}
      />
      <Row
        icon={<GlyphTile icon="globe" />}
        title={a.hubFull}
        detail="The full name"
        render={press(() => void copyText(a.hubFull))}
      />
      <Row title="Change short name…" variant="action" disabled={disabled} render={press(onEdit)} />
    </Group>
  );
}

/** Each listed person and the NetBird user they are: any device of that user is them. Status only. */
function NetbirdPeople({ n }: { n: NetbirdLinks }) {
  const groups = [
    n.usersGroup && `Peers in “${n.usersGroup}” may sign in`,
    n.adminsGroup && `peers in “${n.adminsGroup}” are admins`,
  ].filter(Boolean);
  return (
    <Group
      header="NetBird"
      footer={`A person is the NetBird user behind a device, so every device they add is them. ${
        groups.length ? `${groups.join('; ')}. ` : ''
      }agentctl doctor prints the line that pins each person to their NetBird user.`}
    >
      {n.people.map((p) => (
        <Row
          key={p.email}
          icon={<GlyphTile icon="link" tone={p.userId ? undefined : 'warn'} />}
          title={p.email}
          detail={p.userId ? `Linked to NetBird user ${p.userId}` : 'Matched by email, not pinned yet'}
        />
      ))}
    </Group>
  );
}

/** A sheet that posts its form and closes once the hub took it. */
function useSheet(url: string, onClose: () => void) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  return {
    open,
    busy,
    shut,
    send: (body: Record<string, unknown>) => {
      setBusy(true);
      void act(url, body)
        .then((ok) => {
          if (ok) shut(false);
        })
        .finally(() => {
          setBusy(false);
        });
    },
  };
}

function AddSheet({ d, onClose }: { d: Data; onClose: () => void }) {
  const fixed = d.access.fixedOwner;
  const sheet = useSheet('/api/manage/add', onClose);
  const [id, setId] = useState('');
  const [email, setEmail] = useState(fixed);
  const [memory, setMemory] = useState('');
  const [cpus, setCpus] = useState('');
  const fromEmail = (v: string) => {
    setEmail(v);
    if (!id || id === agentIdFromEmail(email)) setId(agentIdFromEmail(v));
  };
  const newPerson = !fixed && email.includes('@') && !d.owners.includes(emailKey(email));
  const taken = d.agents.some((a) => a.id === id);
  const access = d.access.published
    ? 'Its own container and files, on your tailnet. Its AI accounts are set up the first time it’s opened.'
    : `Its own container, files and ${d.access.cloudflare ? 'sign-in through Cloudflare' : 'sign-in'}; the person can open it as soon as it’s up.`;
  return (
    <FormSheet
      open={sheet.open}
      onOpenChange={sheet.shut}
      title="Add an agent"
      submit="Add"
      busy={sheet.busy}
      canSubmit={!!id && !taken && email.includes('@')}
      onSubmit={() => {
        sheet.send({ id, email, memory, cpus });
      }}
    >
      <Group
        footer={
          taken
            ? `There’s already an agent called ${id}.`
            : d.storage.mode === 'per-person' && newPerson
              ? d.storage.personSize === 'auto'
                ? 'A new person gets a disk of their own; everyone’s share is worked out again, and disks that shrink stop their agents for a few minutes.'
                : `A new person gets a disk of ${d.storage.personSize}.`
              : access
        }
      >
        {fixed ? (
          <Row title="For" value={fixed} />
        ) : (
          <Row
            title="For"
            trailing={field('Who it’s for', email, fromEmail, 'sara@example.com', {
              type: 'email',
              list: 'agent-owners',
            })}
          />
        )}
        <Row
          title="Name"
          trailing={field(
            'Name',
            id,
            (v) => {
              setId(slug(v));
            },
            fixed ? 'research' : 'sara',
          )}
        />
      </Group>
      <datalist id="agent-owners">
        {d.owners.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </datalist>
      <Group header="Limits" footer="Empty keeps the default.">
        <Row title="Memory" trailing={field('Memory', memory, setMemory, d.defaults.memory ?? '12g')} />
        <Row
          title="CPUs"
          trailing={field('CPUs', cpus, setCpus, String(d.defaults.cpus ?? 4), { inputMode: 'numeric' })}
        />
      </Group>
    </FormSheet>
  );
}

function ResizeSheet({ agent, d, onClose }: { agent: ManagedAgent; d: Data; onClose: () => void }) {
  const sheet = useSheet('/api/manage/resize', onClose);
  const [memory, setMemory] = useState(agent.customMemory ? agent.memory : '');
  const [cpus, setCpus] = useState(agent.customCpus ? String(agent.cpus) : '');
  const body = () => {
    const out: Record<string, string> = { id: agent.id };
    const m = memory.trim() || 'default';
    const c = cpus.trim() || 'default';
    if (m !== (agent.customMemory ? agent.memory : 'default')) out.memory = m;
    if (c !== (agent.customCpus ? String(agent.cpus) : 'default')) out.cpus = c;
    return out;
  };
  return (
    <FormSheet
      open={sheet.open}
      onOpenChange={sheet.shut}
      title={`Resize ${agent.id}`}
      submit="Resize"
      busy={sheet.busy}
      canSubmit={Object.keys(body()).length > 1}
      onSubmit={() => {
        sheet.send(body());
      }}
    >
      <Group footer="It restarts with the new limits; its chats and files stay. Mid-task, the change waits for the task to end. Empty keeps the default.">
        <Row title="Memory" trailing={field('Memory', memory, setMemory, d.defaults.memory ?? '')} />
        <Row
          title="CPUs"
          trailing={field('CPUs', cpus, setCpus, String(d.defaults.cpus ?? ''), { inputMode: 'numeric' })}
        />
      </Group>
    </FormSheet>
  );
}

function RemoveSheet({ agent, onClose }: { agent: ManagedAgent; onClose: () => void }) {
  const sheet = useSheet('/api/manage/remove', onClose);
  const [deleteData, setDeleteData] = useState(false);
  const [confirm, setConfirm] = useState('');
  return (
    <FormSheet
      open={sheet.open}
      onOpenChange={sheet.shut}
      title={`Remove ${agent.id}`}
      submit={deleteData ? 'Delete' : 'Remove'}
      busy={sheet.busy}
      canSubmit={!deleteData || confirm === agent.id}
      onSubmit={() => {
        sheet.send({ id: agent.id, deleteData, confirm });
      }}
    >
      <Group
        footer={
          deleteData
            ? `Frees ${agent.used ? gb(agent.used) : 'its space'}; it can’t be undone. Type ${agent.id} to go on.`
            : `Its container stops and ${agent.owner} can no longer open it. Its home, workspace and chats stay: an agent added with the same name gets them back.`
        }
      >
        <SwitchRow title="Delete its files too" checked={deleteData} onCheckedChange={setDeleteData} />
        {deleteData && <Row title="Name" trailing={field('Type its name', confirm, setConfirm, agent.id)} />}
      </Group>
    </FormSheet>
  );
}

function AddressSheet({ a, onClose }: { a: Addresses; onClose: () => void }) {
  const sheet = useSheet('/api/manage/address', onClose);
  const [auto, setAuto] = useState(!a.set);
  const [name, setName] = useState(a.set ? a.short : '');
  const given = name.trim().toLowerCase();
  return (
    <FormSheet
      open={sheet.open}
      onOpenChange={sheet.shut}
      title="Short address"
      submit="Apply"
      busy={sheet.busy}
      canSubmit={auto || LABEL.test(given)}
      onSubmit={() => {
        sheet.send({ shortHost: auto ? '' : given });
      }}
    >
      <Group
        footer={
          auto
            ? `The first part of the machine’s tailnet name. ${!a.set && a.short ? `Found now: ${a.short}.` : 'Nothing found yet.'}`
            : given && !LABEL.test(given)
              ? 'One name with no dots: letters, digits and dashes.'
              : `Used in place of ${a.full}.`
        }
      >
        <SwitchRow title="Automatic" checked={auto} onCheckedChange={setAuto} />
        {!auto && <Row title="Name" trailing={field('Short name', name, setName, a.full.split('.')[0])} />}
      </Group>
    </FormSheet>
  );
}

function DisksSheet({ d, onClose }: { d: Data; onClose: () => void }) {
  const s = d.storage;
  const sheet = useSheet('/api/manage/disks', onClose);
  const [auto, setAuto] = useState(s.personSize === 'auto');
  const [size, setSize] = useState(s.personSize === 'auto' ? '' : s.personSize);
  const [reserve, setReserve] = useState(s.hostReserve);
  const people = Math.max(1, s.people.length);
  const reserveBytes = reserve.endsWith('%')
    ? ((s.host?.size ?? 0) * Number.parseFloat(reserve)) / 100
    : Number.parseFloat(reserve) * 2 ** 30;
  const share = s.host ? Math.floor((s.host.size - (Number.isFinite(reserveBytes) ? reserveBytes : 0)) / people) : 0;
  return (
    <FormSheet
      open={sheet.open}
      onOpenChange={sheet.shut}
      title="Disk sizes"
      submit="Apply"
      busy={sheet.busy}
      canSubmit={auto || !!size}
      onSubmit={() => {
        sheet.send({ personSize: auto ? 'auto' : size, hostReserve: auto ? reserve : '' });
      }}
    >
      <Group
        footer={
          auto
            ? `The server’s disk less a reserve, split evenly${share > 0 ? `: about ${gb(share, 0)} for each of ${plural(people, 'person', 'people')} now` : ''}. A disk that shrinks stops its agents for a few minutes.`
            : 'The same size for everyone. Disks never shrink below what they hold.'
        }
      >
        <SwitchRow title="Automatic" checked={auto} onCheckedChange={setAuto} />
        {auto ? (
          <Row title="Keep for this machine" trailing={field('Keep for this machine', reserve, setReserve, '15%')} />
        ) : (
          <Row title="Each person’s disk" trailing={field('Each person’s disk', size, setSize, '80g')} />
        )}
      </Group>
    </FormSheet>
  );
}
