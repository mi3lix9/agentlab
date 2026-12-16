import { render, screen } from '@testing-library/react';
import { Markdown } from '@/shared/components/Markdown';

// A board's Markdown: its own files show as images (a Linear upload through Docket's file route, which holds the
// key); any other image stays its alt text, so a page never loads from elsewhere.

describe('Markdown on a board', () => {
  it('shows Docket’s files as images and loads Linear uploads through Docket', () => {
    const linear = 'https://uploads.linear.app/a/b/plan.png';
    render(
      <Markdown
        board="b1"
        text={`![shot](/api/docket/attachment?id=ab12)\n\n![plan](${linear})\n\n![tracker](https://example.com/t.png)\n\n[spec.pdf](https://uploads.linear.app/a/b/spec.pdf)`}
      />,
    );
    expect(screen.getByRole('img', { name: 'shot' }).getAttribute('src')).toBe('/api/docket/attachment?id=ab12');
    expect(screen.getByRole('img', { name: 'plan' }).getAttribute('src')).toBe(
      `/api/docket/file?board=b1&url=${encodeURIComponent(linear)}`,
    );
    expect(screen.queryByRole('img', { name: 'tracker' })).toBeNull();
    expect(screen.getByText('tracker')).toBeTruthy();
    // a PDF opens in a new tab (Docket's files can't be framed)
    const pdf = screen.getByRole('link', { name: 'spec.pdf' });
    expect(pdf.getAttribute('href')).toBe(
      `/api/docket/file?board=b1&url=${encodeURIComponent('https://uploads.linear.app/a/b/spec.pdf')}`,
    );
    expect(pdf.getAttribute('target')).toBe('_blank');
  });

  it('leaves addresses as written off a board', () => {
    render(<Markdown text="[spec](https://uploads.linear.app/a/b/spec.pdf)" />);
    expect(screen.getByRole('link', { name: 'spec' }).getAttribute('href')).toBe(
      'https://uploads.linear.app/a/b/spec.pdf',
    );
  });
});
