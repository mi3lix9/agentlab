import type { Convert, Pool } from '@agentlab/core/hub-parts';
import { convertWords, type ConvertWords } from '@agentlab/core/convert-rules';
import { dateLabel } from './format';

/** A conversion in words (as `agentctl status` says it): its line, how far for the bar (null: under way, amount
 * unknown; undefined: no bar), and whether it is stuck until someone acts. */
export function convertLine(c: Convert): ConvertWords {
  return convertWords(c, c.running !== false, {
    interrupted: 'the next update or apply resumes it',
    paused: '',
    blocked: ' · the next update installs it',
  });
}

/** A disk's filesystem in words: 'ext4 → btrfs · Copying 42% …' while it converts, 'btrfs ✓ converted Tue, Dec 1'
 * after, else as mounted; null when not known (not mounted, or an older watcher). */
export function fsLine(disk: Partial<Pool> | null | undefined, c?: Convert | null): string | null {
  if (c) return `${CONVERTING} · ${convertLine(c).text}`;
  if (disk?.fs === 'btrfs' && disk.converted) return `btrfs ✓ converted ${dateLabel(disk.converted)}`;
  return disk?.fs ?? null;
}

export const CONVERTING = 'ext4 → btrfs';
