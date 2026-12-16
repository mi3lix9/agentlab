// The viewer's agents' companions on a board: each agent's list, the tools its own agent may call, and one companion's page.

import { useState } from 'react';
import { useAgentCompanions, useCompanionAct, useDocketTools, type CompanionAct } from '@/features/docket/api/docket';
import type { AgentCompanion, AgentCompanions } from '@agentlab/core/accounts';
import type { Board as DocketBoard } from '@agentlab/core/docket';
import { deriveHandle, handleOf } from '@agentlab/core/docket-rules';
import { chatApp } from '@/shared/utils/companion';
import {
  blankPersona,
  handleProblem,
  PALETTE,
  PERSONA_TEMPLATES,
  personaBody,
  toggledTool,
  toolCatalogue,
  toolSummary,
  type McpGroup,
  type PersonaDraft,
} from '@/features/docket/utils/docketSettings';
import { useFeedback } from '@/shared/hooks/feedback';
import { capitalize } from '@/shared/utils/format';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  Textarea,
  check,
  ChipMenu,
  ColorPicker,
  GlyphTile,
  page,
  press,
  RingMark,
  SaveBar,
  Screen,
  Text,
  TextField,
} from '@agentlab/ui';
import { useBack } from '@/shared/hooks/history';

/** The viewer's agents' companions (a picker when they have more than one): each agent keeps its own, and an @mention
 * of one runs on the writer's own agent. */
export function Companions({ d, home }: { d: DocketBoard; home: string }) {
  const agents = d.me.agents;
  const [agent, setAgent] = useState(agents[0] ?? '');
  if (!agents.length)
    return (
      <EmptyState icon={<Icon name="sparkle" />} title="No agent yet">
        Companions live on an agent. Once you have one, write its companions here and @mention them on any issue.
      </EmptyState>
    );
  return (
    <>
      {agents.length > 1 && (
        <ChipMenu
          label="Agent"
          icon="bot"
          value={agent}
          options={agents.map((a) => ({ value: a, label: a }))}
          onChange={setAgent}
        />
      )}
      <AgentCompanionsList key={agent} agent={agent} home={home} />
    </>
  );
}

function AgentCompanionsList({ agent, home }: { agent: string; home: string }) {
  const own = useAgentCompanions(agent, true);
  const tools = useDocketTools(true).data;
  const act = useCompanionAct(agent);
  const groups = tools ? toolCatalogue(tools) : [];
  if (own.error)
    return (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title={`Could not read ${agent}’s companions`}>
        {own.error.message}
      </EmptyState>
    );
  if (!own.data) return <SkeletonRows count={4} />;
  const list = own.data.companions;
  return (
    <>
      <Group
        header={`${agent}’s companions`}
        footer={`Roles you write for ${agent}. @mention one on an issue and your agent answers in that role, in the thread. Their replies stay in Docket until you share them.`}
      >
        {list.length === 0 && (
          <Row
            icon={<RingMark name="QA" color={PALETTE[7]?.color ?? ''} />}
            title="No companions yet"
            detail="For example @qa, a careful tester: write “@qa does this handle an empty list?” on an issue and it reads the code and answers there."
            wrap
          />
        )}
        {list.map((p) => (
          <Row
            key={p.id}
            icon={<RingMark name={p.name} color={p.color} />}
            title={`${p.name} · @${p.handle}`}
            detail={[
              p.role,
              p.model === 'fast' ? 'Fast model' : 'Default model',
              toolSummary(groups, p.tools),
              p.apps.length ? p.apps.map((a) => chatApp(a).name).join(', ') : 'Docket only',
            ]
              .filter(Boolean)
              .join(' · ')}
            wrap
            chevron
            render={page(`${home}/companions/${encodeURIComponent(agent)}/${p.id}`)}
          />
        ))}
        <Row
          variant="action"
          icon={<Icon name="plus" />}
          title="Add a companion"
          render={page(`${home}/companions/${encodeURIComponent(agent)}/new`)}
        />
      </Group>
      {groups.length > 0 && <AgentTools key={own.data.own.join(',')} groups={groups} tools={own.data.own} act={act} />}
    </>
  );
}

/** Docket's MCP tools as rows to tick, the reads then the writes, each with what it does. */
function ToolRows({ groups, tools, onToggle }: { groups: McpGroup[]; tools: string[]; onToggle: (t: string) => void }) {
  return groups.map((g) => (
    <Group key={g.name} header={`${g.name} tools`} footer={g.help}>
      {g.tools.map((t) => {
        const on = tools.includes(t.id);
        return (
          <Row
            key={t.id}
            icon={<GlyphTile icon={on ? 'check' : t.writes ? 'edit' : 'eye'} tone={on ? 'accent' : undefined} />}
            title={t.label}
            detail={t.help}
            wrap
            render={check(on, () => {
              onToggle(t.id);
            })}
          />
        );
      })}
    </Group>
  ));
}

/** The tools of the agent's own chats (not a companion's): its default set. */
function AgentTools({ groups, tools, act }: { groups: McpGroup[]; tools: string[]; act: CompanionAct }) {
  const [draft, setDraft] = useState(tools);
  const changed = draft.join(',') !== tools.join(',');
  return (
    <>
      <Text variant="section">Your agent’s own chats</Text>
      <Text tone="muted">The Docket tools a chat may call when it speaks for you rather than for a companion.</Text>
      <ToolRows
        groups={groups}
        tools={draft}
        onToggle={(t) => {
          setDraft(toggledTool(groups, draft, t));
        }}
      />
      {changed && (
        <SaveBar
          what="tools"
          onDiscard={() => {
            setDraft(tools);
          }}
          onSave={() => act('tools', { companion: 'agent', tools: draft })}
        />
      )}
    </>
  );
}

/** One companion, added or edited: the handle follows the name until it is edited. */
export function PersonaPage({
  d,
  agent,
  id,
  back,
}: {
  d: DocketBoard;
  agent: string;
  id: string;
  back: { label: string; to: string };
}) {
  const own = useAgentCompanions(agent, true);
  const tools = useDocketTools(true).data;
  if (!own.data || !tools)
    return (
      <Screen title="Companion" back={back}>
        {own.error ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title={`Could not read ${agent}’s companions`}>
            {own.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const persona = id === 'new' ? null : (own.data.companions.find((p) => p.id === id) ?? null);
  const taken = [
    agent.toLowerCase(),
    d.me.handle,
    ...own.data.companions.filter((p) => p.id !== id).map((p) => p.handle),
  ];
  return (
    <PersonaForm
      agent={agent}
      persona={persona}
      taken={taken}
      groups={toolCatalogue(tools)}
      connectors={own.data.connectors}
      back={back}
    />
  );
}

export function PersonaForm({
  agent,
  persona,
  taken,
  groups,
  connectors,
  back,
}: {
  agent: string;
  persona: AgentCompanion | null;
  taken: string[];
  groups: McpGroup[];
  connectors: AgentCompanions['connectors'];
  back: { label: string; to: string };
}) {
  const goBack = useBack();
  const { confirm } = useFeedback();
  const act = useCompanionAct(agent);
  const [f, setF] = useState<PersonaDraft>(() =>
    persona
      ? {
          name: persona.name,
          handle: persona.handle,
          role: persona.role,
          prompt: persona.prompt,
          model: persona.model,
          tools: persona.tools,
          connectors: persona.connectors,
          color: persona.color,
        }
      : blankPersona(groups),
  );
  const [ownHandle, setOwnHandle] = useState(!!persona);
  const [error, setError] = useState('');
  const set = (values: Partial<PersonaDraft>) => {
    setF((was) => ({ ...was, ...values }));
  };
  const problem = handleProblem(f.handle, taken);
  const done = () => {
    goBack(back.to);
  };
  const save = async () => {
    setError('');
    try {
      if (await act('save', personaBody(f, persona?.id), true)) done();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async () => {
    if (!persona) return;
    const ok = await confirm(
      `Delete @${persona.handle}? Its replies stay on the issues; it can't be mentioned any more.`,
      {
        action: 'Delete',
        danger: true,
      },
    );
    if (ok && (await act('delete', { id: persona.id }))) done();
  };
  return (
    <Screen
      title={persona ? persona.name : 'New companion'}
      back={back}
      actions={
        <Button variant="filled" size="sm" disabled={!f.name.trim() || !!problem} onClick={() => void save()}>
          {persona ? 'Save' : 'Add'}
        </Button>
      }
    >
      <Group footer={f.handle && problem ? problem : f.handle ? `Mention it as @${f.handle}.` : 'How you @mention it.'}>
        <Row
          icon={<RingMark name={f.name || '?'} color={f.color} />}
          title="Name"
          trailing={
            <TextField
              aria-label="Name"
              placeholder="QA"
              value={f.name}
              onChange={(e) => {
                set(
                  ownHandle ? { name: e.target.value } : { name: e.target.value, handle: deriveHandle(e.target.value) },
                );
              }}
            />
          }
        />
        <Row
          title="Handle"
          trailing={
            <TextField
              aria-label="Handle"
              placeholder="qa"
              value={f.handle}
              onChange={(e) => {
                setOwnHandle(true);
                set({ handle: handleOf(e.target.value) });
              }}
            />
          }
        />
        <Row
          title="Role"
          trailing={
            <TextField
              aria-label="Role"
              placeholder="Tests changes and finds what breaks"
              value={f.role}
              onChange={(e) => {
                set({ role: e.target.value.slice(0, 120) });
              }}
            />
          }
        />
      </Group>
      <Group
        header="Prompt"
        footer="What it is, how it works and what it answers with. It reads the issue and the thread."
      >
        <Row
          title={
            <Textarea
              aria-label="Prompt"
              placeholder="You are…"
              rows={8}
              value={f.prompt}
              onChange={(e) => {
                set({ prompt: e.target.value.slice(0, 8000) });
              }}
            />
          }
        />
        {!f.prompt.trim() &&
          PERSONA_TEMPLATES.map((t) => (
            <Row
              key={t.key}
              variant="action"
              icon={<Icon name="sparkle" />}
              title={`Start from ${t.key}`}
              render={press(() => {
                const name = f.name.trim() || t.name;
                set({
                  prompt: t.prompt,
                  role: f.role.trim() || t.role,
                  name,
                  ...(ownHandle ? {} : { handle: deriveHandle(name) }),
                });
              })}
            />
          ))}
      </Group>
      <Group header="Model">
        <Row
          title={
            <SegmentedControl
              aria-label="Model"
              value={f.model}
              onValueChange={(v) => {
                set({ model: v === 'fast' ? 'fast' : 'default' });
              }}
            >
              <SegmentedControlItem value="default">Default</SegmentedControlItem>
              <SegmentedControlItem value="fast">Fast</SegmentedControlItem>
            </SegmentedControl>
          }
        />
      </Group>
      <Text tone="muted">The Docket tools its chat may call. A tool left unticked is refused.</Text>
      <ToolRows
        groups={groups}
        tools={f.tools}
        onToggle={(t) => {
          set({ tools: toggledTool(groups, f.tools, t) });
        }}
      />
      {connectors.length > 0 && (
        <Group header="Connectors" footer="Named in its prompt as ones it may use; not enforced yet.">
          {connectors.map((c) => {
            const on = f.connectors.includes(c.name);
            return (
              <Row
                key={c.name}
                icon={<GlyphTile icon={on ? 'check' : 'link'} tone={on ? 'accent' : undefined} />}
                title={capitalize(c.name)}
                detail={c.what}
                wrap
                render={check(on, () => {
                  set({ connectors: on ? f.connectors.filter((x) => x !== c.name) : [...f.connectors, c.name] });
                })}
              />
            );
          })}
        </Group>
      )}
      <Group header="Colour">
        <Row
          title={
            <ColorPicker
              label="Colour"
              value={f.color}
              options={PALETTE}
              onChange={(color) => {
                set({ color });
              }}
            />
          }
        />
      </Group>
      {error && (
        <Group>
          <Row icon={<GlyphTile icon="alert" tone="bad" />} title={<span role="alert">{error}</span>} wrap />
        </Group>
      )}
      {persona && (
        <Group>
          <Row
            variant="destructive"
            icon={<Icon name="trash" />}
            title={`Delete @${persona.handle}`}
            render={press(() => void remove())}
          />
        </Group>
      )}
    </Screen>
  );
}
