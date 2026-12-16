import { themeTokens, type ThemeSource, type ThemeTokens } from './bridge.logic';

// T3's look as it is drawn now: each token is resolved by the browser on a hidden probe, so a custom theme, Increase
// Contrast and the interface font size come through as the person set them.

function resolved(probe: HTMLElement, source: ThemeSource): string {
  const property = source.kind === 'color' ? 'color' : 'width';
  probe.style.removeProperty(property);
  probe.style.setProperty(property, `var(${source.from})`);
  return getComputedStyle(probe).getPropertyValue(property);
}

export function readThemeTokens(): ThemeTokens {
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;inset:0 auto auto 0';
  document.body.append(probe);
  try {
    const mono = getComputedStyle(document.documentElement).getPropertyValue('--font-mono');
    return themeTokens(
      (source) => resolved(probe, source),
      { sans: getComputedStyle(document.body).fontFamily, mono },
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    );
  } finally {
    probe.remove();
  }
}

/** Calls `onChange` (once a frame at most) when something on <html> that carries the theme changes. */
export function watchThemeTokens(onChange: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      onChange();
    });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme-id'],
  });
  return () => {
    observer.disconnect();
    if (frame !== 0) cancelAnimationFrame(frame);
  };
}
