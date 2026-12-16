import { McpUnanswered } from '@/features/docket-mcp/errors.ts';

// An answer that never came is a failure the agent's link reports, not a silence.
export const unanswered = (): never => {
  throw new McpUnanswered({ message: 'Docket did not answer in time.' });
};
