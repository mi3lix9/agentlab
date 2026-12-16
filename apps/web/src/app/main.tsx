import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '@/shared/api/client';
import { every, startLive } from '@/shared/api/live';
import { registerWorker } from '@/features/push';
import { boot } from './boot';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: every(10_000),
      // live updates and polling keep what is shown fresh: a page switch or a return to the app shows what it has
      staleTime: 15_000,
      refetchOnWindowFocus: false, // coming back reads the shown queries once (startLive), not twice
      retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    },
  },
});

startLive(queryClient);
registerWorker();

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('index.html has no #root');
boot(root, queryClient);
