import { cleanup } from '@testing-library/react';
import { clearToasts } from '#packages/ui/src/feedback.ts';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, expect, vi } from 'vitest';

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;

// jsdom has no top layer, animations or layout; UI SDK popups need these to open
const nothing = () => undefined;
HTMLElement.prototype.showPopover = nothing;
HTMLElement.prototype.hidePopover = nothing;
Element.prototype.getAnimations = () => [];
Element.prototype.animate = () =>
  ({
    finished: Promise.resolve(),
    cancel: nothing,
    finish: nothing,
    pause: nothing,
    play: nothing,
    reverse: nothing,
    addEventListener: nothing,
    currentTime: 0,
  }) as unknown as Animation;
Element.prototype.scrollIntoView = nothing;
// nor pointer capture, which the kit's selection, switch and press take while a pointer drags them
Element.prototype.setPointerCapture = nothing;
Element.prototype.releasePointerCapture = nothing;
Element.prototype.hasPointerCapture = () => false;
Element.prototype.checkVisibility = () => true;
Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
globalThis.ResizeObserver = class {
  observe = nothing;
  unobserve = nothing;
  disconnect = nothing;
};
if (!document.querySelector('#test-popover'))
  document.head.append(
    Object.assign(document.createElement('style'), {
      id: 'test-popover',
      textContent: '[popover] { display: block !important }',
    }),
  );

// A file that mocks modules (vi.mock) gets the app's modules fresh, before and after it: modules an earlier file
// loaded would keep the real ones, and the mocked ones would reach the files after it. Other files share them.
const mocks = /\bvi\.mock\(/.test(readFileSync(expect.getState().testPath ?? '', 'utf8'));
if (mocks) vi.resetModules();

// The toaster and its overlay entries are one global per worker: a toast left over after a test would make UI SDK warn
// about a missing host a second later, in whichever file runs then.
afterEach(() => {
  cleanup();
  clearToasts();
});

// This file runs before every test file, and files share a worker's globals: after each, put back what it changed.
afterAll(() => {
  if (mocks) vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
  document.title = '';
  window.history.replaceState(null, '', '/');
});

// jsdom has no media queries: every query is false (light, motion allowed, a phone-width layout)
globalThis.matchMedia = (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: nothing,
    removeEventListener: nothing,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList;
