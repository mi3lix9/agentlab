// What an upload is, from its bytes, and a name safe to show for it.
import type { FileType } from '@agentlab/core/docket';

const EXT: Record<FileType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
  for (let n = 0; n < text.length; n++) if (bytes[at + n] !== text.charCodeAt(n)) return false;
  return true;
}

// What the bytes are, from their signature; undefined for anything else (SVG and HTML among them).
export function sniff(bytes: Uint8Array): FileType | undefined {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 'PNG\r\n\u001A\n')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return 'image/gif';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp';
  if (ascii(bytes, 4, 'ftyp')) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
  }
  if (ascii(bytes, 0, '%PDF-')) return 'application/pdf';
  return undefined;
}

// A name safe to show and to put in a header and in Markdown: no folders, control characters or brackets, and the
// extension its bytes have.
export function safeName(raw: string, type: FileType): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/[\p{Cc}"<>[\]\\`]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const stem = clean
    .replace(/\.[^.]*$/, '')
    .slice(0, 100)
    .trim();
  return `${stem || (type === 'application/pdf' ? 'document' : 'image')}.${EXT[type]}`;
}
