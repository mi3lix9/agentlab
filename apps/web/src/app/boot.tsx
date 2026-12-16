import type { QueryClient } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiProvider } from '@/shared/api/provider';
import { BrowserRouter } from 'react-router';
import { startEmbed } from '@agentlab/ui/embed';
import { applyScheme } from '@agentlab/ui/mode';
import { applyHubTheme, paintBars } from '@agentlab/ui/theme';
import { embedded } from '@/shared/api/embed';
import { guardSheets } from '@/shared/hooks/history';
import { Shell } from './shell/Shell';
import '@agentlab/ui/hub.css';

/** The hub: its shell and screens on the API and its live updates. */
export function boot(root: HTMLElement, queryClient: QueryClient) {
  applyHubTheme();
  applyScheme();
  if (embedded()) startEmbed();
  paintBars();
  guardSheets();
  createRoot(root).render(
    <StrictMode>
      <ApiProvider client={queryClient}>
        <BrowserRouter>
          <Shell />
        </BrowserRouter>
      </ApiProvider>
    </StrictMode>,
  );
}
