import { useAgents, useDisplay, useNav, useNowBoard, useOverview } from '@/shared/api/queries';
import { ONLINE } from '@/shared/utils/agentState';
import { HOST_AGENT } from '@/shared/utils/hostAgent';
import { notable } from '@/features/stacks/utils/activity';
import { ago, containerLabel, gb, gbFromMB, pct, plural, toneFor } from '@/shared/utils/format';
import {
  useNow,
  GlyphTile,
  page,
  Screen,
  Tiles,
  Count,
  Group,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
} from '@agentlab/ui';
import { useScheme, useSolidSurfaces } from '@agentlab/ui/mode';
import { useAct } from '@/shared/hooks/act';
import { HostAgentCard } from '@/features/host-agent';
import { T3Desktop } from '@/features/t3-frontend';

// each page's glyph, so the list reads at a glance
const ICONS: Readonly<Record<string, string>> = {
  jobs: 'bolt',
  manage: 'people',
  services: 'server',
  config: 'gear',
  storage: 'disk',
  cleanup: 'archive',
  secrets: 'key',
  notifications: 'bell',
  activity: 'clock',
};

// where each page sits: the machine, or one tap down under Advanced
const MACHINE = ['services', 'storage', 'secrets', 'activity', 'jobs', 'manage'];
const ADVANCED = ['config', 'cleanup'];

const usedTone = (p: number) => (toneFor(p) === 'ok' ? undefined : toneFor(p));

/** The machine the agents run on: how it's doing, its pages, and how this hub looks. */
export default function System() {
  const overview = useOverview();
  const nav = useNav().data;
  const agents = useNowBoard().data?.agents;
  const [scheme, toggleScheme] = useScheme();
  const [solid, setSolid] = useSolidSurfaces();
  const tiles = overview.data?.tiles;
  const stacks = overview.data?.stacks?.rows ?? [];
  const sick = stacks.flatMap((s) => s.containers.filter((c) => !c.healthy).map((c) => ({ s, c })));
  const pages = nav?.system ?? [];
  const pageRow = (key: string) => {
    const p = pages.find((x) => x.key === key);
    if (!p) return null;
    const detail =
      key === 'services' && stacks.length
        ? sick.length
          ? `${sick.length} not healthy`
          : `${plural(
              stacks.reduce((n, s) => n + s.containers.length, 0),
              'container',
            )} healthy`
        : p.note;
    return (
      <Row
        key={p.key}
        icon={<GlyphTile icon={ICONS[p.key] ?? 'gear'} tone={key === 'services' && sick.length ? 'bad' : undefined} />}
        title={p.label}
        detail={detail}
        trailing={p.count ? <Count n={p.count} capsule /> : undefined}
        chevron
        render={page(p.path)}
      />
    );
  };
  const busy = agents?.reduce((n, a) => n + a.running + a.background, 0) ?? 0;
  const off = tiles?.agents.off ?? [];
  const hostDown = !!tiles?.host && tiles.host.state !== 'online';
  const disk = tiles?.disk;
  const memory = tiles?.memory;
  const machine = MACHINE.map(pageRow).filter(Boolean);
  const advanced = ADVANCED.map(pageRow).filter(Boolean);
  const storage = pages.some((p) => p.key === 'storage');
  const now = useNow();
  const latest = overview.data?.activity?.find(notable);

  return (
    <Screen
      title="System"
      status={
        overview.data && (
          <Status tone={sick.length ? 'bad' : off.length || hostDown ? 'warn' : 'ok'}>
            {sick.length
              ? `${sick.length} not healthy`
              : off.length
                ? `${plural(off.length, 'agent')} offline`
                : hostDown
                  ? `${HOST_AGENT} ${ONLINE[tiles.host?.state ?? 'offline'].label.toLowerCase()}`
                  : 'All systems OK'}
          </Status>
        )
      }
    >
      {tiles?.host && <SystemHost />}
      <Tiles groups>
        {!overview.data ? (
          <SkeletonRows count={5} />
        ) : (
          <Group header="Now">
            <Row
              icon={<GlyphTile icon="play" tone={busy ? 'info' : undefined} />}
              title="Working"
              value={busy ? plural(busy, 'chat') : 'All idle'}
            />
            {tiles?.agents && (
              <Row
                icon={
                  <GlyphTile
                    icon="bot"
                    tone={off.some((a) => ONLINE[a.state].tone === 'bad') ? 'bad' : off.length ? 'warn' : undefined}
                  />
                }
                title="Agents online"
                detail={
                  off.length
                    ? off.map((a) => `${a.name} ${ONLINE[a.state].label.toLowerCase()}`).join(' · ')
                    : undefined
                }
                value={`${tiles.agents.online} of ${tiles.agents.total}`}
                chevron
                render={page('/agents')}
              />
            )}
            {tiles?.companions && (
              <Row
                icon={
                  <GlyphTile icon="chat" tone={tiles.companions.live < tiles.companions.total ? 'bad' : undefined} />
                }
                title="Companions live"
                value={`${tiles.companions.live} of ${tiles.companions.total}`}
                chevron
                render={page('/companions')}
              />
            )}
            {memory && (
              <Row
                icon={<GlyphTile icon="bolt" tone={usedTone(pct(memory.usedMB, memory.poolMB))} />}
                title="Agent memory"
                value={`${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB, 0)} GB`}
              />
            )}
            {disk && (
              <Row
                icon={<GlyphTile icon="disk" tone={usedTone(pct(disk.used, disk.size))} />}
                title={tiles.diskLabel || 'Disk'}
                value={`${gb(disk.avail)} free`}
                chevron={storage}
                render={storage ? page('/storage') : undefined}
              />
            )}
            {!!overview.data.converts?.length && (
              <Row
                icon={<GlyphTile icon="disk" tone="info" />}
                title="Converting to btrfs"
                value={plural(overview.data.converts.length, 'disk')}
                chevron={storage}
                render={storage ? page('/storage') : undefined}
              />
            )}
            {latest && (
              <Row
                icon={
                  <GlyphTile
                    icon={latest.ok === false ? 'alert' : 'disk'}
                    tone={latest.ok === false ? 'bad' : 'info'}
                  />
                }
                title={latest.title}
                detail={ago(latest.at, now)}
                chevron
                render={page(latest.to || `/activity?show=${latest.ok === false ? 'failed' : 'storage'}`)}
              />
            )}
          </Group>
        )}
        {sick.length > 0 && (
          <Group header="Not healthy">
            {sick.map(({ s, c }) => (
              <Row
                key={c.name}
                icon={<GlyphTile icon="alert" tone="bad" />}
                title={containerLabel(c.name)}
                detail={`${s.label} · ${c.status}`}
                chevron={pages.some((p) => p.key === 'services')}
                render={pages.some((p) => p.key === 'services') ? page('/services') : undefined}
              />
            ))}
          </Group>
        )}
        {machine.length > 0 && <Group header="Machine">{machine}</Group>}
        <Group header="This hub" footer="Solid surfaces swap glass for plain panels, as Reduce Transparency does.">
          {pageRow('notifications')}
          {nav?.display && <Presenting />}
          <SwitchRow
            icon={<GlyphTile icon="moon" />}
            title="Dark"
            checked={scheme === 'dark'}
            onCheckedChange={toggleScheme}
          />
          <SwitchRow
            icon={<GlyphTile icon="photo" />}
            title="Solid surfaces"
            checked={solid}
            onCheckedChange={setSolid}
          />
        </Group>
        <T3Desktop />
        <Group header="Advanced">
          {advanced}
          <Row icon={<GlyphTile icon="sparkle" />} title="Design system" chevron render={page('/design')} />
        </Group>
      </Tiles>
    </Screen>
  );
}

/** The host agent at the top of the machine's page, as on Agents: it runs here, as root. */
function SystemHost() {
  const host = useAgents().data?.agents.find((a) => a.host);
  const now = useNowBoard().data?.agents.find((a) => a.name === host?.name);
  return host ? <HostAgentCard a={host} now={now} /> : null;
}

/** Presenting, on or off here, and what it hides one level down. */
function Presenting() {
  const display = useDisplay().data;
  const act = useAct();
  return (
    <>
      <SwitchRow
        icon={<GlyphTile icon="share" />}
        title="Presenting"
        checked={!!display?.presenting}
        disabled={!display}
        onCheckedChange={(on) => void act('/api/display/presenting', { on }, { quiet: true })}
      />
      <Row icon={<GlyphTile icon="search" />} title="Choose what hides" chevron render={page('/display')} />
    </>
  );
}
