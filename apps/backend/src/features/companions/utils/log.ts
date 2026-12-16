// The end of a companion's log, for the hub's Logs tab.
import { fileTail } from '@/core/files.ts';
import { LOG_TAIL } from './view.ts';

// (end of the log, its mtime in ms); ('', 0) before it ever ran.
export function tail(path: string): { text: string; at: number } {
  try {
    const { text, mtimeMs } = fileTail(path, LOG_TAIL);
    return { text, at: mtimeMs };
  } catch {
    return { text: '', at: 0 };
  }
}
