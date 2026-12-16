import { createContext, useContext } from 'react';
import type { Priority } from '@agentlab/core/docket';
import type { Decisions } from '@/shared/api/actions';

/** What a new issue starts with: the column it was added from, its parent, a title typed in a quick add. */
export interface IssuePreset {
  status?: string;
  parent?: string;
  title?: string;
  priority?: Priority;
  labels?: string[];
  project?: string;
  board?: string;
}

/** What every screen can reach in the shell: the palette, the new-issue sheet, and the owner's decisions. */
export interface ShellApi {
  openPalette: () => void;
  newIssue: (preset?: IssuePreset) => void;
  decisions: Decisions;
  /** A sheet of a screen's own is up: the tab bar steps aside. */
  sheetUp: (up: boolean) => void;
  /** A selection bar floats where the live pin sits: the pin steps aside while something is picked. */
  picking: (up: boolean) => void;
  /** A screen's own foot (a pinned composer) on a phone: the tab bar gives it its place, and the live pin steps aside
   * (it would cover the page's own parts). Each `owner` holds its own claim, and 'none' gives back only that one, so an
   * old screen letting go late never takes the place from the screen now showing. */
  pageFoot: (owner: object, foot: PageFoot) => void;
}

export type PageFoot = 'none' | 'shut' | 'open';

export const ShellContext = createContext<ShellApi | null>(null);

export function useShell(): ShellApi {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error('useShell outside the shell');
  return shell;
}
