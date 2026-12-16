// A ping mark's time: the ISO time T3 gives, and the milliseconds hub.db keeps.

export const ms = (iso: string): number => {
  const at = iso ? Date.parse(iso) : 0;
  return Number.isNaN(at) ? 0 : at;
};
export const iso = (atMs: number): string => (atMs ? new Date(atMs).toISOString() : '');
