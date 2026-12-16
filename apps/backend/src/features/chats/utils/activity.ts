// The runs of these nudges whose restart the owner cancelled.
export const cancelledRuns = (nudges: readonly { run: string; state: string }[]): string[] =>
  nudges.filter((n) => n.state === 'cancelled').map((n) => n.run);
