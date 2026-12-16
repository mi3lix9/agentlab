import { useState } from 'react';
import type { PersonApp, PersonRow } from '@agentlab/core/hub-people';
import { chatApp } from '@/shared/utils/companion';
import { appNames, commonLink, LINK_SENTENCES, LINK_WORDS, markName } from '@/features/channels/utils/people';
import { IdentityRow } from '@/features/channels/components/IdentityRow';
import { Danger, Group, GlyphTile, PageSheet, PersonMark, PickerSheet, Row, RowMenu, Text, press } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

/** One app's identity of a person, opening them in that app. Only an app joined another way than the rest says why; the
 * sheet says it once for the others. */
function Identity({
  person,
  app,
  common,
}: {
  person: PersonRow;
  app: PersonRow['apps'][number];
  common: PersonApp['link'];
}) {
  const act = useAct();
  const alone = person.apps.length < 2;
  return (
    <IdentityRow
      app={app}
      note={
        app.link !== common &&
        LINK_WORDS[app.link] && (
          <Text as="div" variant="footnote" tone="muted">
            {LINK_WORDS[app.link]}
          </Text>
        )
      }
      accessory={
        alone ? undefined : (
          <RowMenu
            label={`${app.name} on ${chatApp(app.app).name}: actions`}
            actions={[
              {
                label: 'Not this person',
                icon: 'close',
                danger: true,
                onSelect: () => {
                  void act('/api/people', { do: 'unlink', channel: app.channel, id: app.id });
                },
              },
            ]}
          />
        )
      }
    />
  );
}

/** A person: their apps and how each joined them, merging with another person, splitting them apart. */
export function PersonSheet({
  person,
  others,
  onClose,
}: {
  person: PersonRow | undefined;
  others: PersonRow[];
  onClose: () => void;
}) {
  const act = useAct();
  const [merging, setMerging] = useState(false);
  return (
    <>
      <PageSheet
        open={!!person}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        title={person?.name ?? ''}
        snug
      >
        {person && (
          <>
            <Group header="Their apps" footer={LINK_SENTENCES[commonLink(person)]}>
              {person.apps.map((a) => (
                <Identity key={`${a.channel}:${a.id}`} person={person} app={a} common={commonLink(person)} />
              ))}
            </Group>
            <Group>
              <Row
                icon={<GlyphTile icon="person" />}
                title="Merge with…"
                variant="action"
                render={press(() => {
                  setMerging(true);
                })}
              />
            </Group>
            {person.apps.length > 1 && (
              <Group header="Advanced">
                <Row
                  title={<Danger>Split apart</Danger>}
                  render={press(() => {
                    void act(
                      '/api/people',
                      { do: 'split', person: person.id },
                      {
                        confirm: {
                          title: `Split ${person.name}?`,
                          text: 'Each app’s account becomes its own person. They stay apart until you merge them.',
                          confirm: 'Split',
                          danger: true,
                        },
                      },
                    ).then((done) => {
                      if (done) onClose();
                    });
                  })}
                />
              </Group>
            )}
          </>
        )}
      </PageSheet>
      <PickerSheet
        open={merging}
        onOpenChange={setMerging}
        title={`Merge ${person?.name ?? ''} with`}
        placeholder="Search people"
        empty="No one else to merge with"
        items={others.map((o) => ({
          value: o.id,
          label: o.name,
          hint: appNames(o).join(' · '),
          icon: <PersonMark name={markName(o.name)} size="tiny" />,
        }))}
        onPick={(id) => {
          if (!person) return;
          void act('/api/people', { do: 'merge', a: person.id, b: id }).then((done) => {
            if (done) onClose();
          });
        }}
      />
    </>
  );
}
