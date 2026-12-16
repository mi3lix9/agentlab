// The files' own shapes: what is kept beside an upload's bytes and beside a Linear file's, and what an upload is told.
import { FileType } from '@agentlab/core/docket';
import { z } from 'zod';

export const Upload = z.object({
  board: z.string(),
  type: FileType,
  name: z.string(),
  size: z.number(),
  at: z.number(),
  by: z.string(),
  linear: z.string(), // the address Linear serves it at ('' : not sent to Linear)
});
export type Upload = z.infer<typeof Upload>;

export const Cached = z.object({
  url: z.string(),
  type: z.string(), // as served: a FileType, or application/octet-stream for anything else
  name: z.string(),
  size: z.number(),
  at: z.number(),
  board: z.string(), // uploaded to this board ('' : fetched from Linear)
  upload: z.string(), // its bytes are this upload's (never evicted); '' : the cache's own copy
});
export type Cached = z.infer<typeof Cached>;

export interface UploadInput {
  board: string;
  issue?: string | undefined;
  name: string;
}
