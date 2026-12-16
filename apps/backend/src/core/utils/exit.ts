// A command that cannot go on: its message goes to stderr, its code is the exit code (the agent's `companion` and
// `channel` commands).
export class Exit extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}
