// The wires between an agent's Accounts app and the hub, the host or a companion (contracts' accounts, runtime and
// bridge) keep epoch seconds: an agent is updated at another time than the hub, so an older one still sends and reads
// seconds. The sender turns its ms into seconds here, the reader turns them back; nothing else on a wire changes.

export const wireSeconds = (ms: number): number => ms / 1000;

export const fromWireSeconds = (seconds: number): number => Math.round(seconds * 1000);

export const wireSecondsOrNull = (ms: number | null): number | null => (ms === null ? null : wireSeconds(ms));

export const fromWireSecondsOrNull = (seconds: number | null): number | null =>
  seconds === null ? null : fromWireSeconds(seconds);
