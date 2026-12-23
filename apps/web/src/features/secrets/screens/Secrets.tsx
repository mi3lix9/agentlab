import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useSecrets, useSecretValue, useSecretVersions } from '@/shared/api/queries';
import type { Secret, SecretKind } from '@agentlab/core/hub-system';
import { ago, plural, versionLabel } from '@/shared/utils/format';
import {
  filterSecrets,
  isKind,
  KIND_LABELS,
  kindCounts,
  users,
  type KindFilter,
  type SecretFilter,
} from '@/features/secrets/utils/secretFilter';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SearchField,
  SkeletonRows,
  Status,
  BarButton,
  BodyField,
  ChipMenu,
  Console,
  FormSheet,
  GlyphTile,
  Inline,
  PageSheet,
  press,
  RowMenu,
  Screen,
  Stack,
  TextField,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';
import { EventGroup } from '@/shared/components/events';

const back = { label: 'System', to: '/system' };

/** What a change to it does, in words. */
const ON_CHANGE: Record<SecretKind, string> = {
  restart: 'Restarts a service',
  copy: 'Copied into agents',
  read: 'Read when used',
  unmapped: 'Not mapped',
};

type Opened = { mode: 'view' | 'edit'; name: string } | { mode: 'new' };

/** The filters in the address, so a filtered list can be shared and comes back. */
function readFilter(params: URLSearchParams): SecretFilter {
  const effect = params.get('effect');
  return { q: params.get('q') ?? '', kind: isKind(effect) ? effect : 'all', usedBy: params.get('usedBy') ?? '' };
}

/** The cluster's own secrets first, then each extra folder's; only groups with something to show. */
function groups(shown: Secret[], all: Secret[]): [string, Secret[]][] {
  const names = [...new Set(['', ...all.map((s) => s.group)])];
  return names
    .map((g): [string, Secret[]] => [g, shown.filter((s) => s.group === g)])
    .filter(([, items]) => items.length > 0);
}

/** Every file in the server's secrets folder: what uses it, what a change does, its versions. */
export default function Secrets() {
  const read = useSecrets();
  const act = useAct();
  const [params, setParams] = useSearchParams();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [history, setHistory] = useState<string | null>(null);
  const filter = readFilter(params);
  const setFilter = (change: Partial<SecretFilter>) => {
    // the address bar, not the last render's params: a change made before the next render isn't lost
    const next = { ...readFilter(new URLSearchParams(window.location.search)), ...change };
    const query: Record<string, string> = {};
    if (next.q) query.q = next.q;
    if (next.kind !== 'all') query.effect = next.kind;
    if (next.usedBy) query.usedBy = next.usedBy;
    setParams(query, { replace: true });
  };
  const add = (
    <BarButton
      icon="plus"
      label="New secret"
      onClick={() => {
        setOpened({ mode: 'new' });
      }}
    />
  );
  const d = read.data;
  if (!d)
    return (
      <Screen title="Secrets" back={back} actions={add}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read secrets">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={8} />
        )}
      </Screen>
    );
  const shown = filterSecrets(d.items, filter);
  const filtered = !!filter.q || filter.kind !== 'all' || !!filter.usedBy;
  const unmapped = d.items.filter((s) => s.kinds.includes('unmapped')).length;
  const counts = kindCounts(d.items, filter);
  const usedBy = users(d.items, filter);
  return (
    <Screen
      title="Secrets"
      back={back}
      actions={add}
      status={
        <Status tone={unmapped ? 'warn' : 'ok'}>
          {`${plural(d.items.length, 'file')} · ${unmapped ? `${unmapped} not mapped` : 'all mapped'}`}
        </Status>
      }
    >
      <Stack gap="section">
        <SearchField
          aria-label="Search secrets"
          placeholder="Search"
          value={filter.q}
          onChange={(e) => {
            setFilter({ q: e.target.value });
          }}
        />
        <Inline gap="sm" wrap>
          <ChipMenu
            label="On change"
            icon="filter"
            value={filter.kind}
            options={(Object.keys(KIND_LABELS) as KindFilter[]).map((k) => ({
              value: k,
              label: k === 'all' ? 'Any change' : `${KIND_LABELS[k]} · ${counts[k]}`,
            }))}
            onChange={(kind) => {
              setFilter({ kind });
            }}
          />
          {usedBy.length > 0 && (
            <ChipMenu
              label="Used by"
              icon="person"
              value={filter.usedBy}
              options={[
                { value: '', label: 'Used by anyone' },
                ...usedBy.map((u) => ({ value: u.name, label: `${u.name} · ${u.count}` })),
              ]}
              onChange={(usedBy) => {
                setFilter({ usedBy });
              }}
            />
          )}
        </Inline>
      </Stack>
      {shown.length ? (
        groups(shown, d.items).map(([group, items]) => (
          <Group
            key={group}
            header={group || 'Cluster secrets'}
            footer={
              group
                ? undefined
                : 'A change applies within 30 seconds: copied where it’s used, services restarted. 5 versions kept.'
            }
          >
            {items.map((s) => (
              <SecretRow
                key={s.name}
                s={s}
                onOpen={(mode) => {
                  setOpened({ mode, name: s.name });
                }}
                onHistory={() => {
                  setHistory(s.name);
                }}
                onDelete={() => {
                  void act(
                    '/api/secrets/delete',
                    { name: s.name },
                    {
                      confirm: {
                        title: `Delete ${s.name}?`,
                        text: 'Its earlier versions are deleted too. This can’t be undone.',
                        confirm: 'Delete',
                        danger: true,
                      },
                    },
                  );
                }}
              />
            ))}
          </Group>
        ))
      ) : (
        <EmptyState
          icon={<Icon name={filtered ? 'search' : 'key'} />}
          title={filtered ? 'No secrets match' : 'No secrets yet'}
          action={
            filtered ? (
              <Button
                variant="gray"
                onClick={() => {
                  setFilter({ q: '', kind: 'all', usedBy: '' });
                }}
              >
                Clear filters
              </Button>
            ) : (
              <Button
                variant="gray"
                onClick={() => {
                  setOpened({ mode: 'new' });
                }}
              >
                New secret
              </Button>
            )
          }
        >
          {filtered
            ? 'Try another search, or clear the filters.'
            : 'Add the first one; it’s applied wherever it’s mapped.'}
        </EmptyState>
      )}
      <EventGroup header="Recent changes" footer="What the watcher did after each change." events={d.events} />
      <SecretSheets
        opened={opened}
        secret={opened && opened.mode !== 'new' ? d.items.find((s) => s.name === opened.name) : undefined}
        onOpen={setOpened}
      />
      <Versions
        name={history}
        onClose={() => {
          setHistory(null);
        }}
      />
    </Screen>
  );
}

function SecretRow({
  s,
  onOpen,
  onHistory,
  onDelete,
}: {
  s: Secret;
  onOpen: (mode: 'view' | 'edit') => void;
  onHistory: () => void;
  onDelete: () => void;
}) {
  const title = s.label || s.name;
  const unmapped = s.kinds.includes('unmapped');
  return (
    <Row
      icon={<GlyphTile icon="key" tone={unmapped ? 'warn' : undefined} />}
      title={title}
      detail={[
        s.kinds.map((k) => ON_CHANGE[k]).join(', '),
        s.used_by.join(', ') || 'Nothing uses it yet',
        ago(s.modified),
      ].join(' · ')}
      accessory={
        <RowMenu
          label={`${title}: actions`}
          actions={[
            {
              label: 'View',
              icon: 'search',
              onSelect: () => {
                onOpen('view');
              },
            },
            {
              label: 'Edit',
              icon: 'edit',
              onSelect: () => {
                onOpen('edit');
              },
            },
            {
              label: s.versions ? `History · ${s.versions}` : 'No earlier versions',
              icon: 'clock',
              disabled: !s.versions,
              onSelect: onHistory,
            },
            { label: 'Delete…', icon: 'trash', danger: true, onSelect: onDelete },
          ]}
        />
      }
      render={press(() => {
        onOpen('view');
      })}
    />
  );
}

/** A secret's value, fetched when opened and never kept: read it, change it, or make a new one. */
function SecretSheets({
  opened,
  secret,
  onOpen,
}: {
  opened: Opened | null;
  secret?: Secret;
  onOpen: (o: Opened | null) => void;
}) {
  const name = opened && opened.mode !== 'new' ? opened.name : null;
  const value = useSecretValue(name);
  const [kept, setKept] = useState<Opened | null>(opened);
  if (opened && opened !== kept) setKept(opened);
  const close = () => {
    onOpen(null);
  };
  return (
    <>
      <PageSheet
        open={opened?.mode === 'view'}
        onOpenChange={(o) => {
          if (!o) close();
        }}
        title={kept && kept.mode !== 'new' ? kept.name : ''}
      >
        {secret && (secret.about || secret.how) && (
          <Group header="About">
            {secret.about && <Row title={secret.about} wrap />}
            {secret.how && <Row title={secret.how} detail="How to get or replace it" wrap />}
          </Group>
        )}
        {secret && (
          <Group>
            <Row title="Used by" value={secret.used_by.join(', ') || 'Nothing yet'} />
            <Row title="On change" value={secret.effect} />
          </Group>
        )}
        {value.data ? (
          <Console label="Value">{value.data.value}</Console>
        ) : value.error ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read it">
            {value.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={2} />
        )}
        <Group>
          <Row
            icon={<GlyphTile icon="share" />}
            title="Copy value"
            variant="action"
            disabled={!value.data}
            render={press(() => {
              if (value.data) void copyText(value.data.value);
            })}
          />
          <Row
            icon={<GlyphTile icon="edit" />}
            title="Edit"
            variant="action"
            render={press(() => {
              if (name) onOpen({ mode: 'edit', name });
            })}
          />
        </Group>
      </PageSheet>
      {opened?.mode === 'edit' && value.data && (
        <SecretForm
          key={opened.name}
          mode="edit"
          initialName={opened.name}
          initialValue={value.data.value}
          onDone={close}
        />
      )}
      {opened?.mode === 'new' && <SecretForm key="new" mode="new" initialName="" initialValue="" onDone={close} />}
    </>
  );
}

function SecretForm({
  mode,
  initialName,
  initialValue,
  onDone,
}: {
  mode: 'new' | 'edit';
  initialName: string;
  initialValue: string;
  onDone: () => void;
}) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(initialName);
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const close = (o: boolean) => {
    setOpen(o);
    if (!o) onDone();
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={close}
      title={mode === 'new' ? 'New secret' : initialName}
      submit="Save"
      busy={busy}
      canSubmit={!!name.trim() && value !== (mode === 'new' ? '' : initialValue)}
      onSubmit={() => {
        setBusy(true);
        void act(mode === 'new' ? '/api/secrets/create' : '/api/secrets/save', { name: name.trim(), value })
          .then((ok) => {
            if (ok) close(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      {mode === 'new' && (
        <Group footer="A companion’s goes in companions/<name>/<file>. Map it in the hub’s secrets map to apply it anywhere.">
          <Row
            title="File"
            trailing={
              <TextField
                aria-label="File name"
                placeholder="service-token.txt"
                value={name}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setName(e.target.value);
                }}
              />
            }
          />
        </Group>
      )}
      <BodyField
        aria-label="Value"
        placeholder="Value"
        value={value}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => {
          setValue(e.target.value);
        }}
      />
    </FormSheet>
  );
}

function Versions({ name, onClose }: { name: string | null; onClose: () => void }) {
  const act = useAct();
  const { data } = useSecretVersions(name);
  const [kept, setKept] = useState(name);
  if (name && name !== kept) setKept(name);
  const versions = name ? data?.versions : undefined;
  return (
    <PageSheet
      open={name !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Versions of ${kept ?? ''}`}
    >
      {versions?.length === 0 ? (
        <EmptyState icon={<Icon name="clock" />} title="No earlier versions">
          One is kept each time the value changes.
        </EmptyState>
      ) : !versions ? (
        <SkeletonRows count={3} />
      ) : (
        <Group footer="Newest first. Restoring keeps the current value as a version too.">
          {versions.map((v, i) => (
            <Row
              key={v}
              icon={<GlyphTile icon="clock" tone={i === 0 ? 'info' : undefined} />}
              title={versionLabel(v)}
              detail={i === 0 ? 'The value before the current one' : undefined}
              trailing={
                <Button
                  variant="gray"
                  size="sm"
                  onClick={() => {
                    void act(
                      '/api/secrets/restore',
                      { name, version: v },
                      { confirm: { title: `Restore ${name ?? ''} to this version?`, confirm: 'Restore' } },
                    );
                  }}
                >
                  Restore
                </Button>
              }
            />
          ))}
        </Group>
      )}
    </PageSheet>
  );
}
