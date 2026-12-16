// Why a chat waiting out a usage limit won't be started again: its chat settled in T3 (`why`, from its last ended run)
// or the owner cancelled that run's restart; '' while it still waits or nobody can say.
export async function pauseClosed(
  [run, why]: [string, string],
  cancelled: (thread: string) => Promise<string[]>,
  thread: string,
): Promise<string> {
  if (why) return why;
  if (!run) return '';
  try {
    return (await cancelled(thread)).includes(run) ? 'its restart was cancelled' : '';
  } catch {
    return '';
  }
}
