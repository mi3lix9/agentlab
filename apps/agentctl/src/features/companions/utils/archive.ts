// How a removed companion's data is kept.

// Today as YYYY-MM-DD, in the host's time.
export const today = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// Where <folder>/<name> is kept once removed: <folder>/.removed/<name>-<date>, with -2, -3... after a name already there.
export const archived = (folder: string, name: string, taken: (path: string) => boolean): string => {
  const base = `${folder}/.removed/${name}-${today()}`;
  let dest = base;
  for (let n = 2; taken(dest); n++) dest = `${base}-${n}`;
  return dest;
};
