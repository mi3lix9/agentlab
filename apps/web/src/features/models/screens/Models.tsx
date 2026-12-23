import { useState } from 'react';
import { useParams } from 'react-router';
import { useNav } from '@/shared/api/queries';
import { agentName } from '@/shared/utils/hostAgent';
import { LADDER_NOTE, TIERS, USES, type Tier, type Use } from '@agentlab/core/model-rules';
import type { KeepaliveProvider } from '@agentlab/core/keepalive';
import type { Chosen, ModelSettings, Resolved } from '@agentlab/core/models';
import {
  BrandTile,
  ChipMenu,
  EmptyState,
  FormSheet,
  Group,
  GlyphTile,
  Icon,
  page,
  press,
  Row,
  Screen,
  SkeletonRows,
  Status,
  Wraps,
  SwitchRow,
  useNow,
} from '@agentlab/ui';
import { useModels, useSaveModels } from '@/features/models/api/models';
import { useKeepalive, useSaveKeepalive } from '@/features/models/api/keepalive';
import { lastPing, nextPing, providerOf } from '@/features/models/utils/keepalive';
import {
  effortOptions,
  nameOf,
  pinned,
  runLine,
  TIER_WORDS,
  tierWhy,
  topNote,
  USE_WORDS,
} from '@/features/models/utils/tiers';

const USE_ICONS: Record<Use, string> = {
  helpers: 'branch',
  triage: 'filter',
  leafy: 'chat',
  docket: 'checklist',
  reviews: 'eye',
};
const tierOptions = TIERS.map((t) => ({ value: t, label: TIER_WORDS[t].title }));
const reviewOptions = [
  { value: 'orchestrator' as const, label: 'Orchestrator' },
  { value: 'ladder' as const, label: 'Ladder' },
  ...tierOptions,
];

/** Which model each kind of work runs on: one switch (Token efficiency mode), the three tiers as T3 reports them, and
 * which tier each kind of work uses. */
export default function Models() {
  const { name = '' } = useParams();
  const read = useModels(name);
  const save = useSaveModels(name);
  const host = useNav().data?.agents.find((a) => a.name === name)?.host;
  const d = read.data;
  return (
    <Screen title="Models" back={{ label: agentName({ name, host }), to: `/agents/${name}` }} width="readable">
      {read.isError && !d ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach this agent">
          {read.error.message}
        </EmptyState>
      ) : !d ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          <Group footer="Run helpers and triage on lighter models, and compress command output (RTK), so your usage lasts longer.">
            <SwitchRow
              icon={<GlyphTile icon="bolt" />}
              title="Token efficiency mode"
              wrap
              checked={d.settings.enabled}
              onCheckedChange={(enabled) => void save({ ...d.settings, enabled })}
            />
          </Group>
          {d.settings.enabled ? (
            d.tiers ? (
              <Tiers tiers={d.tiers} settings={d.settings} save={save} />
            ) : (
              <NoModels agent={name} />
            )
          ) : (
            <Group footer="Everything runs on the agent’s own model and command output isn’t compressed. Its instructions say so.">
              <Row
                icon={<GlyphTile icon="sparkle" />}
                title="Agent’s own model"
                detail={d.tiers?.default ? runLine(d.tiers.default) : 'Whatever T3 chooses'}
              />
            </Group>
          )}
          <Keepalive agent={name} />
        </>
      )}
    </Screen>
  );
}

/** One switch for the agent: a tiny ping to each signed-in provider just after its usage window resets, so the next
 * window is always already running; then each provider's last and next ping. */
function Keepalive({ agent }: { agent: string }) {
  const read = useKeepalive(agent);
  const save = useSaveKeepalive(agent);
  const now = useNow(30_000);
  const d = read.data;
  if (!d) return null;
  return (
    <>
      <Group
        header="Usage windows"
        footer="Sends one tiny message to each signed-in provider’s quickest model, just after its usage window resets, so the next window is always already running."
      >
        <SwitchRow
          icon={<GlyphTile icon="clock" />}
          title="Keep usage windows running"
          wrap
          checked={d.enabled}
          onCheckedChange={(enabled) => void save(enabled)}
        />
      </Group>
      {d.enabled && (
        <Group header="Providers">
          {d.providers.length ? (
            d.providers.map((p) => <PingRow key={p.instance} p={p} now={now} />)
          ) : (
            <Row
              icon={<GlyphTile icon="key" />}
              title="No signed-in provider"
              detail="Sign in to Claude or Codex first."
            />
          )}
        </Group>
      )}
    </>
  );
}

function PingRow({ p, now }: { p: KeepaliveProvider; now: number }) {
  const { name, brand } = providerOf(p.driver);
  const lines = [lastPing(p, now), p.signedIn ? nextPing(p, now) : 'Signed out, so no ping'].filter(Boolean);
  return (
    <Row
      icon={brand ? <BrandTile name={brand} label={name} /> : <GlyphTile icon="clock" />}
      title={name}
      detail={<Wraps>{`${lines.join(' · ')} · ${p.model}`}</Wraps>}
      wrap
      trailing={
        !p.signedIn ? (
          <Status tone="warn">Signed out</Status>
        ) : p.tries > 0 ? (
          <Status tone="warn">Retrying</Status>
        ) : undefined
      }
    />
  );
}

function NoModels({ agent }: { agent: string }) {
  return (
    <>
      <EmptyState icon={<Icon name="sparkle" />} title="No models yet">
        T3 hasn’t reported any models for this agent. Sign in to Claude or Codex and they show up here.
      </EmptyState>
      <Group>
        <Row
          icon={<GlyphTile icon="key" />}
          title="Sign-ins and connectors"
          chevron
          render={page(`/agents/${agent}/accounts`)}
        />
      </Group>
    </>
  );
}

type Save = (settings: ModelSettings) => Promise<boolean>;

function Tiers({ tiers, settings, save }: { tiers: Resolved; settings: ModelSettings; save: Save }) {
  const [editing, setEditing] = useState<Tier | null>(null);
  const use = (key: Use, value: string) => void save({ ...settings, uses: { ...settings.uses, [key]: value } });
  return (
    <>
      <Group header="Tiers" footer={`${LADDER_NOTE} A pin overrides all of it.`}>
        {TIERS.map((t) => (
          <Row
            key={t}
            icon={<GlyphTile icon="bolt" />}
            title={TIER_WORDS[t].title}
            detail={
              <Wraps>
                {runLine(tiers.tiers[t])}
                <br />
                {tierWhy(tiers, t)}
              </Wraps>
            }
            wrap
            trailing={tiers.auto[t] ? <Status>Auto</Status> : <Status tone="info">Pinned</Status>}
            chevron
            render={press(() => {
              setEditing(t);
            })}
          />
        ))}
      </Group>
      {tiers.top && (
        <Group header="Top model" footer={topNote(nameOf(tiers.models, tiers.top.model))}>
          <Row
            icon={<GlyphTile icon="sparkle" />}
            title={nameOf(tiers.models, tiers.top.model)}
            detail={<Wraps>{runLine(tiers.top)}</Wraps>}
            wrap
            trailing={<Status>Advice only</Status>}
          />
        </Group>
      )}
      <Group header="Used for">
        {USES.map((u) => (
          <Row
            key={u}
            title={USE_WORDS[u].title}
            detail={<Wraps>{USE_WORDS[u].detail}</Wraps>}
            icon={<GlyphTile icon={USE_ICONS[u]} />}
            wrap
            trailing={
              <ChipMenu
                label={USE_WORDS[u].title}
                value={settings.uses[u]}
                options={u === 'reviews' ? reviewOptions : tierOptions}
                onChange={(v) => {
                  use(u, v);
                }}
              />
            }
          />
        ))}
      </Group>
      {editing && (
        <TierSheet
          key={editing}
          tier={editing}
          tiers={tiers}
          settings={settings}
          save={save}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function TierSheet({
  tier,
  tiers,
  settings,
  save,
  onClose,
}: {
  tier: Tier;
  tiers: Resolved;
  settings: ModelSettings;
  save: Save;
  onClose: () => void;
}) {
  const now: Chosen = tiers.tiers[tier];
  const [model, setModel] = useState(now.model);
  const [effort, setEffort] = useState(now.level ?? '');
  const efforts = effortOptions(tiers.models, model);
  const changed = model !== now.model || effort !== (now.level ?? '');
  const go = (next: ModelSettings) => {
    void save(next).then((ok) => {
      if (ok) onClose();
    });
  };
  return (
    <FormSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`${TIER_WORDS[tier].title} tier`}
      submit="Pin"
      canSubmit={changed}
      onSubmit={() => {
        go(pinned(settings, tiers.instance, tier, { model, effort }));
      }}
    >
      <Group
        footer={`${
          tiers.auto[tier] ? 'Auto picks this from what T3 lists.' : 'Pinned: it stays until you set it back to auto.'
        }${tiers.models.find((m) => m.model === model)?.role === 'top' ? ` ${topNote(nameOf(tiers.models, model))}` : ''}`}
      >
        <Row
          title="Model"
          wrap
          detail={
            <ChipMenu
              label="Model"
              value={model}
              options={tiers.models.map((m) => ({
                value: m.model,
                label: m.role === 'top' ? `${m.model} (own limit)` : m.model,
              }))}
              onChange={(m) => {
                setModel(m);
                setEffort('');
              }}
            />
          }
        />
        <Row
          title="Effort"
          wrap
          detail={<ChipMenu label="Effort" value={effort} options={efforts} onChange={setEffort} />}
        />
        {!tiers.auto[tier] && (
          <Row
            icon={<GlyphTile icon="restart" />}
            title="Set back to auto"
            variant="action"
            render={press(() => {
              go(pinned(settings, tiers.instance, tier, null));
            })}
          />
        )}
      </Group>
    </FormSheet>
  );
}
