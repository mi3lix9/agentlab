// A process's /proc/<pid>/stat, the fields the janitors and the throttle read. The command name is in parentheses and
// may hold spaces and parentheses, so the fields are counted after its last one.
export interface ProcStat {
  state: string; // R, S, D, Z, ...
  parent: number;
  cpu: number; // user + system ticks
  start: number; // ticks after boot
  rssPages: number;
}

// A line the kernel did not write (a missing field) throws: the process is gone or unreadable.
export function parseStat(stat: string, from = 'stat'): ProcStat {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
  const num = (i: number): number => {
    const n = Number(fields[i]);
    if (!Number.isInteger(n)) throw new Error(`${from}: no field ${i}`);
    return n;
  };
  return { state: fields[0] ?? '', parent: num(1), cpu: num(11) + num(12), start: num(19), rssPages: num(21) };
}
