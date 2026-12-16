import type { ReactNode } from 'react';
import type { PersonApp } from '@agentlab/core/hub-people';
import { agoShort } from '@/shared/utils/format';
import { identityLine, openLabel } from '@/features/channels/utils/people';
import { AppTile } from '@/shared/components/AppTile';
import { Icon, link, Row, Text } from '@agentlab/ui';

/** One app's identity of a person: their name there, what tells it from the others (app and handle or masked number) on
 * a line of its own that stays whole, and when they last talked. With an address it is a link that opens them in the
 * app, so the owner can see who it is; `note` is a line under it and `accessory` a control beside it (its own target). */
export function IdentityRow({ app, note, accessory }: { app: PersonApp; note?: ReactNode; accessory?: ReactNode }) {
  return (
    <Row
      icon={<AppTile app={app.app} />}
      title={
        <>
          {app.name}
          <Text as="div" variant="footnote" tone="muted">
            {identityLine(app)}
          </Text>
          {note}
        </>
      }
      value={app.gone ? 'Gone' : agoShort(app.lastMs)}
      trailing={app.url ? <Icon name="external" aria-hidden /> : undefined}
      wrap
      render={app.url ? link(app.url) : undefined}
      aria-label={app.url ? openLabel(app) : undefined}
      accessory={accessory}
    />
  );
}
