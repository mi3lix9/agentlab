// What the hub's relay answered, read leniently: its text as JSON when it is, and what it said went wrong.

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export const refusalText = (json: unknown): string | undefined =>
  (json as { error?: { message?: string } } | undefined)?.error?.message;
