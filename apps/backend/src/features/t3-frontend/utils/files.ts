// A file of the build as it is sent: compressed when the asker takes that and the build script left one beside it.
export type Encoding = 'br' | 'gzip' | '';

export interface Served {
  readonly body: Uint8Array;
  readonly digest: string; // of the file, not of what is sent
  readonly encoding: Encoding;
}

// What the build script names a file's compressed copies.
export const SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz', '': '' };

// The encodings the asker takes, best first; as it is, always.
export function encodingsOf(accept: string | null): readonly Encoding[] {
  const taken = new Set(
    (accept ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => !/;\s*q=0(?:\.0*)?$/.test(part))
      .map((part) => part.split(';')[0]),
  );
  return [...(['br', 'gzip'] as const).filter((e) => taken.has(e)), ''];
}
