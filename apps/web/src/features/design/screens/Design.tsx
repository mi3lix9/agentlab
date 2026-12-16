import { useState } from 'react';
import { AppTile } from '@/shared/components/AppTile';
import {
  Button,
  ChipGroup,
  Count,
  EmptyState,
  Group,
  Icon,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  Status,
  SwitchRow,
  AgentMark,
  FormSheet,
  GlyphTile,
  Inline,
  Kbd,
  LiveCard,
  Mono,
  page,
  PersonMark,
  press,
  QuickActions,
  Screen,
  SectionHeader,
  Stack,
  Text,
  TitleField,
  say,
} from '@agentlab/ui';
import { DecisionCard, type DecisionCardProps } from '@/shared/components/DecisionCard';
import {
  COLOR_ROLES,
  MotionSpecimen,
  RadiusSpecimen,
  SpaceSpecimen,
  Specimen,
  Swatch,
  SwatchGrid,
  TypeSpecimen,
  Wide,
} from '@agentlab/ui/gallery';
import { useShell } from '@/shared/hooks/shell';

const OUT =
  'Hi Sara — the release moved to Thursday. Staging is green; I will post the notes in #releases once it ships.';

const decision = (state: DecisionCardProps['state']): DecisionCardProps => ({
  mark: <PersonMark name="Sara" />,
  who: 'Scout · for Sara',
  when: '4 min',
  title: 'Reply in #ask-tech',
  out: OUT,
  yes: 'Send',
  no: 'Decline',
  canChange: true,
  state,
  error: state === 'failed' ? "Slack didn't answer. Nothing was sent." : undefined,
  onSend: () => say('Sent', { undo: () => undefined }),
  onDecline: () => say('Declined', { undo: () => undefined }),
  onChange: () => undefined,
  onCancelChange: () => undefined,
  onSubmitChange: () => undefined,
  onRetry: () => undefined,
});

// a question the agent puts to you: answered in the card
const asked = (state: DecisionCardProps['state']): DecisionCardProps => ({
  ...decision(state),
  who: 'Scout · ENG-12',
  title: 'A question for you',
  out: 'Should I (a) let the runs finish and then open the draft PR, or (b) stop now and hand back without a PR?',
  asks: true,
  yes: 'Send',
  no: 'Skip',
  canChange: false,
  error: state === 'failed' ? "It didn't go through. Nothing was sent." : undefined,
});

/** The living gallery: every token and part, in its states, from the same code the screens use. */
export default function Design() {
  const { openPalette } = useShell();
  const [on, setOn] = useState(true);
  const [chips, setChips] = useState(['open']);
  const [seg, setSeg] = useState('companions');
  const [sheet, setSheet] = useState(false);
  const [title, setTitle] = useState('');

  return (
    <Screen title="Design system" status={<span>Tokens, parts and rules. DESIGN.md has the why.</span>}>
      <Stack gap="section" label="Colour">
        <SectionHeader title="Colour" />
        <Text variant="subhead" tone="muted">
          Colour means something or it is grey. Every value has light, dark and high-contrast versions.
        </Text>
        <SwatchGrid>
          {COLOR_ROLES.map((c) => (
            <Swatch key={c.name} {...c} />
          ))}
        </SwatchGrid>
      </Stack>

      <Stack gap="section" label="Type">
        <SectionHeader title="Type" />
        <Wide label="Phone sizes; a desktop steps each down">
          <TypeSpecimen />
        </Wide>
      </Stack>

      <Stack gap="section" label="Space, radius, motion">
        <SectionHeader title="Space, radius, motion" />
        <Wide label="Spacing: the 4-pt grid, 8 steps">
          <SpaceSpecimen />
        </Wide>
        <Wide label="Radii">
          <RadiusSpecimen />
        </Wide>
        <Wide label="Durations (0 under Reduce Motion)">
          <MotionSpecimen />
        </Wide>
      </Stack>

      <Stack gap="section" label="Buttons">
        <SectionHeader title="Buttons" />
        <Specimen label="Variants: one filled per screen">
          <Button variant="filled">Send</Button>
          <Button variant="gray">Change…</Button>
          <Button variant="tinted">New issue</Button>
          <Button variant="plain">Cancel</Button>
          <Button variant="destructive">Decline</Button>
        </Specimen>
        <Specimen label="States">
          <Button variant="filled" disabled>
            Disabled
          </Button>
          <Button variant="filled" loading>
            Loading
          </Button>
          <Button variant="tinted" size="sm">
            Small
          </Button>
        </Specimen>
      </Stack>

      <Stack gap="section" label="Small pieces">
        <SectionHeader title="Small pieces" />
        <Specimen label="Status: a dot and a word">
          <Status tone="ok">Live</Status>
          <Status tone="info" live>
            Working
          </Status>
          <Status tone="warn" toned>
            Needs you
          </Status>
          <Status tone="bad">Offline</Status>
          <Status tone="idle">Paused</Status>
        </Specimen>
        <Specimen label="Count, tiles, marks">
          <Count n={3} capsule label="3 waiting" />
          <GlyphTile icon="bot" />
          <GlyphTile icon="alert" tone="warn" />
          <GlyphTile icon="check" tone="ok" />
          <AppTile app="slack" />
          <AppTile app="whatsapp" />
          <AgentMark name="sara" />
          <PersonMark name="Omar" />
        </Specimen>
        <Specimen label="Chips and segmented">
          <ChipGroup
            aria-label="Show"
            value={chips}
            onValueChange={(v) => {
              if (v.length) setChips(v);
            }}
            options={[
              { value: 'open', label: 'Open', count: 12 },
              { value: 'mine', label: 'Mine', count: 4 },
              { value: 'you', label: 'Needs you', count: 1 },
            ]}
          />
          <SegmentedControl
            aria-label="Show"
            value={seg}
            onValueChange={(v) => {
              setSeg(String(v));
            }}
          >
            <SegmentedControlItem value="companions">Companions</SegmentedControlItem>
            <SegmentedControlItem value="channels">Channels</SegmentedControlItem>
          </SegmentedControl>
        </Specimen>
        <Specimen label="Text">
          <Text variant="headline">Headline</Text>
          <Text tone="muted">Secondary</Text>
          <Mono>ENG-42</Mono>
          <Text variant="footnote">
            <Kbd>⌘</Kbd> <Kbd>K</Kbd>
          </Text>
        </Specimen>
      </Stack>

      <Stack gap="section" label="Lists and settings">
        <SectionHeader title="Lists and settings" />
        <Group header="Group header" footer="A footnote explains the group in one or two lines.">
          <Row icon={<GlyphTile icon="bot" />} title="Row with a value" value="3 of 4" />
          <Row
            icon={<GlyphTile icon="chat" />}
            title="Row that opens a page"
            detail="One detail line · never a sentence"
            chevron
            render={page('/')}
          />
          <SwitchRow
            icon={<GlyphTile icon="bell" />}
            title="Switch row"
            detail="The control is always on the right"
            checked={on}
            onCheckedChange={setOn}
          />
          <Row icon={<GlyphTile icon="key" />} title="Disabled row" disabled value="Off" />
          <Row icon={<GlyphTile icon="restart" />} title="Loading row" loading />
          <Row
            icon={<GlyphTile icon="clock" />}
            title="Swipe me on a phone"
            detail="A shortcut: the same action lives elsewhere"
            swipe={{
              trailing: [
                { label: 'Later', icon: <Icon name="clock" />, tone: 'warn', onAction: () => say('Moved to later') },
              ],
            }}
          />
          <Row icon={<GlyphTile icon="plus" />} title="Action row" variant="action" render={press(() => say('Done'))} />
          <Row
            title="Destructive row"
            variant="destructive"
            render={press(() => say('Removed', { undo: () => undefined }))}
          />
        </Group>
        <QuickActions
          aria-label="Quick actions"
          actions={[
            { label: 'Chat', icon: 'chat', onClick: () => undefined },
            { label: 'Terminal', icon: 'terminal', onClick: () => undefined },
            { label: 'Files', icon: 'folder', onClick: () => undefined },
            { label: 'Browser', icon: 'globe', disabled: true },
          ]}
        />
      </Stack>

      <Stack gap="section" label="Cards">
        <SectionHeader title="Cards" />
        <Text variant="subhead" tone="muted">
          Only two cards: a decision, and a live process. Everything else is a row.
        </Text>
        <DecisionCard {...decision('waiting')} />
        <DecisionCard {...decision('sending')} />
        <DecisionCard {...decision('changing')} />
        <DecisionCard {...decision('failed')} />
        <DecisionCard {...asked('waiting')} />
        <DecisionCard {...asked('failed')} />
        <LiveCard
          mark={<AgentMark name="sara" />}
          title="ENG-12 Fix the login redirect"
          step="Running the tests"
          elapsed="4 min"
          steps={['Plan', 'Work', 'PR', 'Review', 'Merge']}
          at={1}
        />
        <LiveCard
          mark={<AgentMark name="lab" />}
          title="ENG-9 Bump the image"
          step="Waiting for your OK to merge"
          waiting
          elapsed="12 min"
          steps={['Plan', 'Work', 'PR', 'Review', 'Merge']}
          at={4}
          to="/docket"
        />
      </Stack>

      <Stack gap="section" label="Feedback">
        <SectionHeader title="Feedback" />
        <Specimen label="Toast, sheet, palette">
          <Button variant="gray" onClick={() => say('Feature on', { undo: () => say('Undone') })}>
            Show a toast
          </Button>
          <Button
            variant="gray"
            onClick={() => {
              setSheet(true);
            }}
          >
            Open a sheet
          </Button>
          <Button variant="gray" onClick={openPalette}>
            Open the palette
          </Button>
        </Specimen>
        <Wide label="Empty state">
          <EmptyState icon={<Icon name="check" />} tone="ok" title="You're all caught up">
            New asks from your companions show up here.
          </EmptyState>
        </Wide>
        <Wide label="Loading">
          <SkeletonRows count={3} />
        </Wide>
        <Inline>
          <Text variant="footnote" tone="muted">
            Errors stay until read and say what happened and what is safe: "Slack didn't answer. Nothing was sent."
          </Text>
        </Inline>
      </Stack>

      <FormSheet
        open={sheet}
        onOpenChange={setSheet}
        title="Sheet title"
        submit="Done"
        canSubmit={!!title.trim()}
        onSubmit={() => {
          setSheet(false);
        }}
      >
        <TitleField
          aria-label="Title"
          placeholder="Type to enable Done"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
          }}
        />
      </FormSheet>
    </Screen>
  );
}
