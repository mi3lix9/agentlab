import { render } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { IssueCard as DocketCard } from '@agentlab/core/docket';
import { RunLine } from '@/features/docket/components/IssueCard';

test("bug 10: counts a working run from when the run last moved, not from the issue's last edit", () => {
  const now = Date.now();
  const card = { stage: 'working', halt: null, waitsOn: '', ran: now - 2 * 60_000, updated: now - 3 * 86_400_000 };
  const { container } = render(<RunLine card={card as unknown as DocketCard} />);
  expect(container.textContent).toBe('Working · 2 min ago');
});
