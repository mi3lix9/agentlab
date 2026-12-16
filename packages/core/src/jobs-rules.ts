// A job's words without Zod, so the hub and the web app say them alike.
import { capitalize } from './text-rules.ts';

// A job's kind in words: "pipeline-step" -> "Pipeline step".
export function kindLabel(name: string): string {
  return capitalize(name.replaceAll('-', ' '));
}
