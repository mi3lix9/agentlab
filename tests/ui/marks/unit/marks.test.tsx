import { render } from '@testing-library/react';
import { AgentMark } from '@agentlab/ui';

describe('AgentMark', () => {
  it('draws a person’s agent as its initial in a hue', () => {
    const { container } = render(<AgentMark name="sara" />);
    const mark = container.firstElementChild as HTMLElement | null;
    expect(mark?.textContent).toBe('S');
    expect(mark?.dataset.mark).toBeUndefined();
  });

  it('draws the host agent as a shield, never a letter, the same at every size', () => {
    for (const size of ['tiny', 'small', 'regular', 'large'] as const) {
      const { container, unmount } = render(<AgentMark name="host" host size={size} />);
      const mark = container.firstElementChild as HTMLElement | null;
      expect(mark?.dataset.mark).toBe('host');
      expect(mark?.textContent).toBe('');
      expect(mark?.querySelector('svg path')).not.toBeNull();
      unmount();
    }
  });

  it('keeps the host agent off the agents’ hues, even one chosen for its name', () => {
    const plain = render(<AgentMark name="host" host />).container.firstElementChild?.className;
    const hued = render(<AgentMark name="host" host hues={{ host: 'blue' }} />).container.firstElementChild?.className;
    expect(hued).toBe(plain);
    expect(render(<AgentMark name="host" />).container.firstElementChild?.className).not.toBe(plain);
  });
});
