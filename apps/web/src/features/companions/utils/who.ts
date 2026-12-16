import type { SettingField } from '@agentlab/core/hub-companions';
import type { ChatAppId } from '@agentlab/core/hub-parts';
import { chatApp } from '@/shared/utils/companion';

export interface WhoGroup {
  app: ChatAppId;
  fields: SettingField[];
  /** Its people are added by phone number, one at a time (WhatsApp's, which the owner also changes from their phone). */
  byNumber: boolean;
}

/** "Who can use Leafy", one section per chat app the companion is on. The people setting holds every app's people (the
 * hub's app_of says whose): each group shows and sets its own app's. The mode and the requests channel are the
 * workspace app's (Slack's team and dry-run modes); without one the requests channel is the first app that can hold
 * it, and an app that can't (WhatsApp) shows none. */
export function whoByChannel(fields: SettingField[], apps: ChatAppId[]): WhoGroup[] {
  const lead = apps.find((a) => chatApp(a).workspace) ?? apps.find((a) => chatApp(a).requestsChannel) ?? apps[0];
  const forApp = (f: SettingField, app: ChatAppId): SettingField[] => {
    if (f.type === 'people') {
      const ids = Array.isArray(f.value) ? (f.value as string[]) : [];
      const of = (id: string) => f.app_of?.[id];
      const options = f.options?.filter((o) => of(o.value) === app);
      return [{ ...f, value: ids.filter((id) => of(id) === app), options }];
    }
    return app === lead && !(!chatApp(app).requestsChannel && f.source === 'channels') ? [f] : [];
  };
  return apps
    .map((app) => ({ app, byNumber: chatApp(app).byNumber, fields: fields.flatMap((f) => forApp(f, app)) }))
    .filter((g) => g.fields.length);
}
