import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePost } from '@/shared/api/actions';
import { useLogsTail } from '@/shared/api/queries';
import { ago, containerLabel } from '@/shared/utils/format';
import { OutputSheet } from '@agentlab/ui';

// A container's last 400 lines, asked of the host's watcher, in a sheet any screen can open.

const GIVE_UP_MS = 45_000;

interface Request {
  name: string;
  since: number;
}

const Logs = createContext<((container: string) => void) | null>(null);

export function LogsProvider({ children }: { children: ReactNode }) {
  const post = usePost();
  const [request, setRequest] = useState<Request | null>(null);
  const [open, setOpen] = useState(false);
  const show = (name: string) => {
    setRequest({ name, since: Date.now() });
    setOpen(true);
    post('/api/services/logs', { name }).catch(() => undefined);
  };
  return (
    <Logs.Provider value={show}>
      {children}
      {request && (
        <Tail
          key={request.since}
          request={request}
          open={open}
          onOpenChange={setOpen}
          onRefresh={() => {
            show(request.name);
          }}
        />
      )}
    </Logs.Provider>
  );
}

function Tail({
  request,
  open,
  onOpenChange,
  onRefresh,
}: {
  request: Request;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => void;
}) {
  const { data } = useLogsTail(request.name, request.since);
  const fresh = data && data.at >= request.since - 1000 ? data : undefined;
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setGaveUp(true);
    }, GIVE_UP_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  const text = fresh
    ? fresh.text || 'No output.'
    : gaveUp
      ? 'The watcher didn’t answer in time. Try Refresh.'
      : 'Fetching the last 400 lines…';
  const lines = fresh?.text ? fresh.text.trimEnd().split('\n').length : 0;
  return (
    <OutputSheet
      open={open}
      onOpenChange={onOpenChange}
      title={containerLabel(request.name)}
      meta={fresh ? `${lines} lines · ${ago(fresh.at)}` : gaveUp ? 'No answer' : 'Fetching'}
      text={text}
      quiet={!fresh}
      onRefresh={onRefresh}
    />
  );
}

/** Opens a container's logs. */
export function useLogs() {
  const open = useContext(Logs);
  if (!open) throw new Error('useLogs outside LogsProvider');
  return open;
}
