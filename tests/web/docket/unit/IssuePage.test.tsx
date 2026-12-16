import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FormatBar } from '@agentlab/ui';
import { IssueTitle } from '@/features/docket/components/IssuePage';

// An issue page's title, edited in place, and the formatting keys that keep the keyboard up.

const titleBox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Title' });

describe('IssueTitle', () => {
  it('saves on Enter, trimmed, and only a change', async () => {
    const onSave = vi.fn<(title: string) => void>();
    render(<IssueTitle title="Retry deliveries" onSave={onSave} />);
    await userEvent.click(titleBox());
    await userEvent.keyboard('{Enter}');
    expect(onSave).not.toHaveBeenCalled();
    await userEvent.clear(titleBox());
    await userEvent.type(titleBox(), '  Retry deliveries with backoff {Enter}');
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Retry deliveries with backoff');
    expect(document.activeElement).not.toBe(titleBox());
  });

  it('puts the title back when emptied, and follows a title changed elsewhere', async () => {
    const onSave = vi.fn<(title: string) => void>();
    const { rerender } = render(<IssueTitle title="Retry deliveries" onSave={onSave} />);
    await userEvent.clear(titleBox());
    await userEvent.tab();
    expect(onSave).not.toHaveBeenCalled();
    expect(titleBox().value).toBe('Retry deliveries');
    rerender(<IssueTitle title="Rate-limit the API" onSave={onSave} />);
    expect(titleBox().value).toBe('Rate-limit the API');
  });

  it('is a heading, not a field, for a viewer', () => {
    render(<IssueTitle title="Retry deliveries" />);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Retry deliveries');
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('FormatBar', () => {
  it('presses a key without taking the focus from the text', async () => {
    const onPress = vi.fn<(key: 'list' | 'code') => void>();
    render(
      <>
        <textarea aria-label="Description" />
        <FormatBar
          keys={[
            { value: 'list', label: 'Bulleted list', icon: 'list' },
            { value: 'code', label: 'Code', icon: 'code' },
          ]}
          onPress={onPress}
        />
      </>,
    );
    const text = screen.getByRole('textbox', { name: 'Description' });
    await userEvent.click(text);
    await userEvent.click(screen.getByRole('button', { name: 'Code' }));
    expect(onPress).toHaveBeenCalledExactlyOnceWith('code');
    expect(document.activeElement).toBe(text);
  });
});
