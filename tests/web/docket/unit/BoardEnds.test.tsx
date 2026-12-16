import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import type { ArchivedBoard as DocketArchivedBoard } from '@agentlab/core/docket';
import { AskProvider } from '@agentlab/ui';
import { Toasts } from '#packages/ui/src/chrome.tsx';
import { deleteLines, namesBoard } from '@/features/docket/utils/docket';
import { FeedbackBridge } from '@/app/shell/feedback';
import { ArchivedBoards, DeleteBoard } from '@/features/docket/screens/BoardEnds';

const ENG: DocketArchivedBoard = { id: 'b1', key: 'ENG', name: 'Engineering', kind: 'team', linear: true, issues: 12 };
const MINE: DocketArchivedBoard = { id: 'b2', key: 'ME', name: 'Mine', kind: 'private', linear: false, issues: 1 };

/** Docket's answers: every POST recorded, each one done. */
function docket() {
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posted.push({ path, body: JSON.parse(init.body as string) as Record<string, unknown> });
        return Promise.resolve(Response.json({ message: 'Done.', issue: null }));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }),
  );
  return posted;
}

function Where() {
  return <output aria-label="Address">{useLocation().pathname}</output>;
}

function show(page: React.ReactNode) {
  render(
    <ApiProvider>
      <AskProvider>
        <FeedbackBridge>
          <MemoryRouter initialEntries={['/docket/settings']}>
            <Routes>
              <Route path="*" element={page} />
            </Routes>
            <Where />
          </MemoryRouter>
          <Toasts />
        </FeedbackBridge>
      </AskProvider>
    </ApiProvider>,
  );
}

/** The desktop layout: 900px and up. */
function desktop() {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('min-width: 900px'),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

// a desktop's media query and Docket's answers are this file's tests' own
afterEach(() => {
  vi.unstubAllGlobals();
});

const address = () => screen.getByRole('status', { name: 'Address' }).textContent;

describe('deleting a board', () => {
  it('says what goes, and Linear keeps its side', () => {
    expect(deleteLines({ name: 'Engineering', kind: 'team', linear: true, issues: 12 })).toEqual([
      'Engineering goes for good, and with it its 12 issues and all their comments and attachments.',
      'So do its members, invitations and agents’ access.',
      'Nothing is deleted in Linear: the board’s sync link is dropped.',
      'This can’t be undone.',
    ]);
    expect(deleteLines({ name: 'Mine', kind: 'private', linear: false })).toEqual([
      'Mine goes for good, and with it every issue, comment and attachment on it.',
      'So does its agents’ access.',
      'This can’t be undone.',
    ]);
    expect(deleteLines({ name: 'Mine', kind: 'private', linear: false, issues: 0 })[0]).toBe(
      'Mine goes for good, and with it its statuses, labels and views.',
    );
    expect(deleteLines({ name: 'Mine', kind: 'private', linear: false, issues: 1 })[0]).toBe(
      'Mine goes for good, and with it its 1 issue and all its comments and attachments.',
    );
  });

  it('takes its key in any case or its name, nothing else', () => {
    for (const typed of ['ENG', 'eng', ' Eng ', 'Engineering', 'engineering'])
      expect(namesBoard({ key: 'ENG', name: 'Engineering' }, typed)).toBe(true);
    for (const typed of ['', 'EN', 'ENGG', 'Engineer'])
      expect(namesBoard({ key: 'ENG', name: 'Engineering' }, typed)).toBe(false);
  });

  it('on a phone: a sheet whose red Delete waits for the key, then deletes and goes to Docket', async () => {
    const posted = docket();
    const closed = vi.fn<() => void>();
    show(<DeleteBoard board={ENG} onClose={closed} />);
    const sheet = await screen.findByRole('dialog', { name: 'Delete ENG?' });
    expect(within(sheet).getByText('Nothing is deleted in Linear: the board’s sync link is dropped.')).toBeTruthy();
    expect(within(sheet).getByText('Type ENG to go on.')).toBeTruthy();
    const go = within(sheet).getByRole('button', { name: 'Delete' });
    expect(go).toHaveProperty('disabled', true);
    await userEvent.type(within(sheet).getByRole('textbox', { name: 'Board key' }), 'en');
    expect(go).toHaveProperty('disabled', true);
    await userEvent.type(within(sheet).getByRole('textbox', { name: 'Board key' }), 'g');
    expect(go).toHaveProperty('disabled', false);
    await userEvent.click(go);
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/delete-board', body: { board: 'b1', confirm: 'eng' } }]);
    });
    await waitFor(() => {
      expect(address()).toBe('/docket');
    });
    expect(closed).toHaveBeenCalledWith();
  });

  it('on a desktop: a centred dialog with Cancel, not a sheet', async () => {
    desktop();
    const posted = docket();
    show(<DeleteBoard board={MINE} onClose={() => undefined} />);
    const dialog = await screen.findByRole('dialog', { name: 'Delete ME?' });
    expect(within(dialog).getByText(/So does its agents’ access\./)).toBeTruthy();
    expect(within(dialog).queryByText(/Linear/)).toBeNull();
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Board key' }), 'Mine{Enter}');
    await waitFor(() => {
      expect(posted.map((p) => p.body)).toEqual([{ board: 'b2', confirm: 'Mine' }]);
    });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('archived boards', () => {
  it('lists the ones you own; Restore brings one back and opens it', async () => {
    const posted = docket();
    show(<ArchivedBoards archived={[ENG, MINE]} header="Archived boards" />);
    const group = screen.getByRole('list', { name: 'Archived boards' });
    expect(within(group).getByText('ENG · 12 issues · Linear')).toBeTruthy();
    expect(within(group).getByText('ME · 1 issue')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Engineering: actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }));
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/restore-board', body: { board: 'b1' } }]);
    });
    await waitFor(() => {
      expect(address()).toBe('/docket/ENG');
    });
  });

  it('offers Delete board… there too, behind the typed key', async () => {
    const posted = docket();
    show(<ArchivedBoards archived={[ENG]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Engineering: actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete board…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Delete ENG?' });
    expect(within(sheet).getByText(/^Engineering goes for good, and with it its 12 issues/)).toBeTruthy();
    await userEvent.type(within(sheet).getByRole('textbox', { name: 'Board key' }), 'Engineering');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/delete-board', body: { board: 'b1', confirm: 'Engineering' } }]);
    });
    // its toast, shown by the hub's toaster (an earlier test's may still be up beside it)
    await expect(screen.findAllByText('Done.')).resolves.not.toHaveLength(0);
  });
});
