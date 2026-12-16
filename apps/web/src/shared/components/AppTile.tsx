import { ChatAppTile } from '@agentlab/ui';
import { chatApp } from '@/shared/utils/companion';

/** A chat app's tile, in the app's own colour, by the app's name or id. */
export function AppTile({ app }: { app: string }) {
  const a = chatApp(app);
  return <ChatAppTile id={a.id} path={a.path} />;
}
