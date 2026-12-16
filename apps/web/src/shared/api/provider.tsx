import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

/** The API's cache for everything under it: the app's own client, or a fresh one that never retries (a test's). */
export function ApiProvider({ client, children }: { client?: QueryClient; children: ReactNode }) {
  const [own] = useState(() => client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={own}>{children}</QueryClientProvider>;
}
