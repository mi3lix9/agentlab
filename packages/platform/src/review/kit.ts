// A repository's QA kit: the folder in the agent's home with the scripts that bring its app up for a review's QA. The
// review brief reads it, the chat that makes one writes it (kit-prompt.ts) and the agent shows what is there.
import { z } from 'zod';

export const KITS = '.agentlab/qa'; // under the agent's home

export const KIT_FILES = {
  up: 'up.sh', // up.sh <checkout> <name> <first port>
  down: 'down.sh', // down.sh <name>
  readme: 'README.md',
  manifest: 'kit.json',
} as const;

export const KitManifest = z.object({
  version: z.literal(1),
  repo: z.string(),
  made: z.number().int(), // epoch ms
  reviews: z.number().int().min(0), // how many old reviews it was made from
  upSeconds: z.number().min(0), // measured
  tools: z.array(z.object({ file: z.string(), what: z.string() })), // what: one line
});
export type KitManifest = z.infer<typeof KitManifest>;

// The manifest in the text of a kit.json; undefined when it is not one.
export function parseKitManifest(text: string): KitManifest | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  return KitManifest.safeParse(json).data;
}

const slug = (repo: string): string => repo.replaceAll('/', '-');

// The kit's folder name of an owner/name repository: <owner>-<repo>.
export const kitFolder = slug;

// The name of a review's outbox folder, before the second that makes it unique.
export const reviewFolder = (repo: string, number: number | string): string => `review-${slug(repo)}-${number}`;

// Whether an outbox folder is one of this repository's reviews: review-<owner>-<repo>-<number>-<time>.
export function isReviewFolder(repo: string, name: string): boolean {
  const prefix = `review-${slug(repo)}-`.toLowerCase();
  return name.toLowerCase().startsWith(prefix) && /^\d+-\d+$/.test(name.slice(prefix.length));
}

// What a review's folder can hold that there is something to learn from.
export const REVIEW_NOTES = ['qa-plan.md', 'qa.md', 'context.md'] as const;
