// A file as it goes out: its bytes, type and name, and the headers it goes with.
import { FileType } from '@agentlab/core/docket';

export interface Served {
  bytes: Uint8Array;
  type: string;
  name: string;
  inline: boolean; // an image or a PDF; anything else is a download
}

// The headers a file goes out with: never rendered as a page of the hub's origin, never sniffed into one.
export function fileHeaders(f: Served): Record<string, string> {
  const plain = f.name.replace(/[^\u0020-\u007E]|["\\]/g, '_');
  const csp =
    f.type === 'application/pdf'
      ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox";
  return {
    'content-type': f.type,
    'content-disposition': `${f.inline ? 'inline' : 'attachment'}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, max-age=31536000, immutable', // an address names one file for good
  };
}

export function served(bytes: Uint8Array, type: string, name: string): Served {
  return { bytes, type, name, inline: FileType.safeParse(type).success };
}
