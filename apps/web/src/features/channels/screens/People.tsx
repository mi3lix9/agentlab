import { useDeferredValue, useMemo, useState } from 'react';
import { usePeople } from '@/shared/api/queries';
import type { PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { plural } from '@/shared/utils/format';
import {
  ambiguousNote,
  appNames,
  filterPeople,
  filterSuggestions,
  howLine,
  markName,
  PAGE_SIZE,
  REASON_WORDS,
  sortPeople,
} from '@/features/channels/utils/people';
import {
  Button,
  EmptyState,
  Footnote,
  Group,
  GlyphTile,
  Icon,
  Inline,
  page as pageLink,
  PersonMark,
  press,
  Row,
  RowMenu,
  Screen,
  SearchField,
  SkeletonRows,
  Text,
} from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
import { useAct } from '@/shared/hooks/act';
import { IdentityRow } from '@/features/channels/components/IdentityRow';
import { CompanionsOrChannels } from '@/features/companions';
import { PersonSheet } from './PersonSheet';

/** Two people the matcher thinks are one: confirmed in one tap, or turned down for good. Under it are both sides' apps,
 * each opening that person in their app, to check who they are before confirming. */
function SuggestionRow({ s }: { s: Suggestion }) {
  const act = useAct();
  return (
    <>
      <Row
        title={`${s.a.name} and ${s.b.name}`}
        detail={REASON_WORDS[s.reason]}
        wrap
        trailing={
          <Button
            variant="tinted"
            size="sm"
            onClick={() => {
              void act('/api/people', { do: 'merge', a: s.a.id, b: s.b.id });
            }}
          >
            Merge
          </Button>
        }
        accessory={
          <RowMenu
            label={`${s.a.name} and ${s.b.name}: actions`}
            actions={[
              {
                label: 'Not the same person',
                icon: 'close',
                danger: true,
                onSelect: () => {
                  void act('/api/people', { do: 'dismiss', a: s.a.id, b: s.b.id });
                },
              },
            ]}
          />
        }
      />
      {[...s.a.apps, ...s.b.apps]
        .filter((a) => !a.gone)
        .map((a) => (
          <IdentityRow key={`${a.channel}:${a.id}`} app={a} />
        ))}
    </>
  );
}

/** One person: a mark, their apps and how sure it is they are one, and the app tiles they are on. */
function PersonLine({ p, onOpen }: { p: PersonRow; onOpen: () => void }) {
  const apps = [...new Set(p.apps.map((a) => a.app))];
  return (
    <Row
      icon={<PersonMark name={markName(p.name)} />}
      title={
        <>
          {p.name}
          <Text as="div" variant="footnote" tone="muted">
            {howLine(p) || appNames(p).join(' · ')}
          </Text>
        </>
      }
      wrap
      trailing={
        <Inline gap="sm">
          {apps.map((a) => (
            <AppTile key={a} app={a} />
          ))}
        </Inline>
      }
      chevron
      render={press(onOpen)}
    />
  );
}

/** Who matters to your companions across your chat apps: those they talked with or you gave access, and anyone you
 * joined or told apart. The rest of your apps' contacts are not listed; searching finds them, and the same person on two
 * apps is joined by number, email or name. */
export default function People() {
  const [q, setQ] = useState('');
  const wanted = useDeferredValue(q);
  const query = usePeople(wanted.trim());
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [openId, setOpenId] = useState<string | null>(null);
  const data = query.data;
  const sorted = useMemo(() => sortPeople(data?.people ?? []), [data?.people]);
  const found = useMemo(() => filterPeople(sorted, wanted), [sorted, wanted]);
  const others = useMemo(() => sortPeople(filterPeople(data?.found ?? [], wanted)), [data?.found, wanted]);
  const shown = found.slice(0, limit);
  const suggested = data ? filterSuggestions(data.suggestions, wanted) : [];
  const open = [...(data?.people ?? []), ...(data?.found ?? [])].find((p) => p.id === openId);
  const searching = wanted.trim() !== '';
  return (
    <Screen title="People">
      <CompanionsOrChannels value="people" />
      {query.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t load your people">
          {query.error.message}
        </EmptyState>
      ) : !data ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          {!data.reachable && (
            <Group>
              <Row
                icon={<GlyphTile icon="alert" tone="warn" />}
                title="Your channels service isn’t answering"
                detail="Your people show once it is back."
                wrap
              />
            </Group>
          )}
          <SearchField
            aria-label="Search people"
            placeholder="Search people and contacts"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setLimit(PAGE_SIZE);
            }}
          />
          {suggested.length > 0 && (
            <Group
              header={`Might be the same person · ${suggested.length}`}
              footer="Merge joins them as one person; you can split them again any time."
            >
              {suggested.map((s) => (
                <SuggestionRow key={s.key} s={s} />
              ))}
            </Group>
          )}
          {shown.length > 0 && (
            <Group header={plural(found.length, 'person', 'people')}>
              {shown.map((p) => (
                <PersonLine
                  key={p.id}
                  p={p}
                  onOpen={() => {
                    setOpenId(p.id);
                  }}
                />
              ))}
              {found.length > shown.length && (
                <Row
                  title={`Show ${Math.min(PAGE_SIZE, found.length - shown.length)} more`}
                  detail={`${found.length - shown.length} not shown`}
                  variant="action"
                  render={press(() => {
                    setLimit(limit + PAGE_SIZE);
                  })}
                />
              )}
            </Group>
          )}
          {others.length > 0 && (
            <Group
              header={`Other contacts · ${others.length}`}
              footer="Not on your list: your companions haven’t talked with them. Open one to see their apps or merge them with someone."
            >
              {others.map((p) => (
                <PersonLine
                  key={p.id}
                  p={p}
                  onOpen={() => {
                    setOpenId(p.id);
                  }}
                />
              ))}
            </Group>
          )}
          {shown.length === 0 && others.length === 0 && suggested.length === 0 && (
            <EmptyState
              icon={<Icon name={searching ? 'search' : 'people'} />}
              title={searching ? 'No one matches' : 'No people yet'}
              action={
                searching ? undefined : (
                  <Button variant="filled" render={pageLink('/channels')}>
                    Open channels
                  </Button>
                )
              }
            >
              {searching
                ? 'Try a name, a number or an app.'
                : 'People show here once your companions talk with them or you give them access. Search to find anyone else in your chat apps.'}
            </EmptyState>
          )}
          {data.ambiguous > 0 && <Footnote>{ambiguousNote(data.ambiguous)}</Footnote>}
          <PersonSheet
            person={open}
            others={data.people.filter((p) => p.id !== openId)}
            onClose={() => {
              setOpenId(null);
            }}
          />
        </>
      )}
    </Screen>
  );
}
