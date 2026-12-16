/** Explicit state machines for the hub's own lifecycles: a state changes only as `MACHINE.to(state, next)`, and a move
 * not listed throws, a bug, never something to work around. */

export class IllegalStateError extends Error {}

export class Machine<S extends string> {
  readonly name: string;
  private readonly moves: Readonly<Record<S, readonly S[]>>;

  constructor(name: string, moves: Readonly<Record<S, readonly S[]>>) {
    this.name = name;
    this.moves = moves;
  }

  can(from: S, to: S): boolean {
    return this.moves[from].includes(to);
  }

  to(from: S, to: S): S {
    if (!this.can(from, to)) throw new IllegalStateError(`${this.name}: ${from} -> ${to}`);
    return to;
  }
}
