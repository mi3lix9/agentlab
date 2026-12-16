import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ScreenBoundary } from '@agentlab/ui';

function Bomb(): never {
  throw new Error('Cannot read properties of undefined');
}

describe('ScreenBoundary', () => {
  it('shows a render error as a message with a way back and a reload', () => {
    vi.spyOn(console, 'error').mockReturnValue();
    render(
      <MemoryRouter>
        <ScreenBoundary title="Settings" back={{ label: 'Board', to: '/docket/ENG' }}>
          <Bomb />
        </ScreenBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByText('This page hit a problem')).toBeTruthy();
    expect(screen.getByText('Cannot read properties of undefined')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });
});
