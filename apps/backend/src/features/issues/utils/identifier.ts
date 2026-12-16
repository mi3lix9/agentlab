// An issue's key: Linear's (ENG-5514) when it is synced, else the board's key and its number (ENG-73). Both find it.
export function identifier(board: { key: string }, issue: { number: number; linearKey?: string | null }): string {
  return issue.linearKey || `${board.key}-${issue.number}`;
}
