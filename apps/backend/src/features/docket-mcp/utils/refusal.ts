// A refusal is a tagged error whose tag ends in one of these: the agent is told its message, any other failure is logged.
const REFUSED = ['NotFound', 'Forbidden', 'Conflict', 'TooLarge', 'Unsupported', 'Unreachable', 'Refused'];

// What to tell the agent of a failure (undefined: not a refusal).
export function refusalOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('_tag' in error) || !('message' in error)) return undefined;
  const { _tag: tag, message } = error;
  if (typeof tag !== 'string' || typeof message !== 'string') return undefined;
  return REFUSED.some((suffix) => tag.endsWith(suffix)) ? message : undefined;
}
