// The host agent: root on this machine, outside the containers, seen by admins only.

/** What the hub calls the host agent wherever it names it, and the machine it runs on. */
export const HOST_AGENT = 'Host agent';
export const THIS_MACHINE = 'This machine';
/** What it is, in a line under its name. */
export const HOST_AGENT_LINE = 'Root on this machine · manages agentlab';
/** Who sees it and where it runs, its page's status line. */
export const HOST_AGENT_WHERE = 'Admins only · on this machine';

/** An agent's name as people read it: the host agent by its role. */
export const agentName = (a: { name: string; host?: boolean }) => (a.host ? HOST_AGENT : a.name);

/** The host agent's names among a list of agents (the nav's), to tell its mark and name apart. */
export const hostNames = (agents: readonly { name: string; host?: boolean }[] | undefined): ReadonlySet<string> =>
  new Set((agents ?? []).filter((a) => a.host).map((a) => a.name));

/** The people's agents counted apart from the host agent: "2 of 3 agents online" never counts it. */
export function peopleOnline(agents: readonly { host?: boolean; online: boolean }[]): {
  online: number;
  total: number;
} {
  const people = agents.filter((a) => !a.host);
  return { online: people.filter((a) => a.online).length, total: people.length };
}
