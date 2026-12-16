// A connection's secrets, by file name: the companion's secrets folder today, a channel's own folder in the channels
// service.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Secret {
  required(name: string): string; // throws when the file is missing
  optional(name: string): string; // '' when the file is missing
}

export function secretsIn(dir: string): Secret {
  const required = (name: string): string => readFileSync(join(dir, name), 'utf8').trim();
  return {
    required,
    optional: (name) => {
      try {
        return required(name);
      } catch {
        return '';
      }
    },
  };
}
