// The files of a vacation reply: what the check is shown of them (images as images, small text quoted, the rest by name,
// type and size), both what the sender sent (saved from their messages) and what the agent attached to the reply. Only
// what the agent attached goes out. A reminder to a teammate carries none (vacation-team.ts).
import { basename, extname, join, relative, sep } from 'node:path';
import { MAX_TRIAGE_IMAGES } from '@agentlab/core/bridge';
import { bytesText } from '@agentlab/core/size-rules';
import { config } from '@/core/companion-config.ts';
import { fileText, pathExists, realPathOf, statOf } from '@/core/files.ts';
import { IMAGE_MAX, IMAGE_TYPES } from '@/features/chats/index.ts';
import type { briefs } from '@/features/briefs/index.ts';
import { attachments, type Item } from '@/features/tasks/index.ts';

const TEXT_TYPES = new Set(['.txt', '.md', '.csv']);
const TEXT_MAX = 2000; // a text file is quoted to the check up to this size
const TEXT_FILES_MAX = 3;
// The sender's images go first and take up to half of what one check may carry; the reply's take the rest.
const SENT_IMAGES_MAX = Math.ceil(MAX_TRIAGE_IMAGES / 2);

export interface ReviewFiles {
  sent: briefs.VacationCheckFile[]; // what the check is told of the files the sender sent
  shown: briefs.VacationCheckFile[]; // what it is told of the files that go with the reply
  images: string[]; // the images of both, as the agent sees their paths
}

// What the check says of a file in the conversation: "[sent an image: shot.png]".
export const sentMarker = (name: string): string =>
  `[sent ${IMAGE_TYPES[extname(name).toLowerCase()] ? 'an image' : 'a file'}: ${name}]`;

// The conversation's lines as the check reads them: a message of files alone is "[sent an image: ...]", never empty (the
// transcript lists a message's files on the line after it, by name and id).
export function withFileMarkers(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const listed = /^\s*files \(fetch by id\): (.*)$/.exec(line)?.[1];
    const last = out.length - 1;
    if (listed === undefined || last < 0) {
      out.push(line);
      continue;
    }
    const names = listed.split(/ \[[^\]\s]+\](?:, |$)/).filter(Boolean);
    out[last] = `${out[last]?.trimEnd()} ${names.map(sentMarker).join(' ')}`;
  }
  return out;
}

// The images already chosen for this check and the text files already quoted of one list.
interface Tally {
  images: string[];
  texts: number;
}

// One file as the check is shown it. `path` is where this companion has it (null when it was never saved); an image goes
// to `tally.images` while there is room under `imageLimit`.
function describe(
  name: string,
  path: string | null,
  root: string,
  tally: Tally,
  imageLimit: number,
): briefs.VacationCheckFile {
  const ext = extname(name).toLowerCase();
  const type = ext.slice(1).toUpperCase();
  if (path === null || !pathExists(path)) return { name, kind: 'other', label: `${type} file`, size: 'not saved' };
  const size = statOf(path).size;
  if (IMAGE_TYPES[ext] && size <= IMAGE_MAX && path.startsWith(root + sep) && tally.images.length < imageLimit) {
    tally.images.push(join(config.AGENT_FILES, relative(root, path)));
    return { name, kind: 'image', label: `${type} image`, size: bytesText(size) };
  }
  if (TEXT_TYPES.has(ext) && size <= TEXT_MAX && tally.texts < TEXT_FILES_MAX) {
    tally.texts += 1;
    return { name, kind: 'text', label: `${type} text`, size: bytesText(size), text: fileText(path) };
  }
  return { name, kind: 'other', label: `${type} file`, size: bytesText(size) };
}

// Where this companion has a file the sender sent, from the path the agent sees it at; null outside the companion's folder.
function savedAt(agentPath: string, root: string): string | null {
  if (!agentPath.startsWith(`${config.AGENT_FILES}/`)) return null;
  const path = join(root, relative(config.AGENT_FILES, agentPath));
  return path.startsWith(root + sep) ? path : null;
}

// The files of a reply, as the check is shown them: `received` are the paths (as the agent sees them) of the files the
// sender sent, and the item's ready files are what goes with the reply.
export function forReview(it: Item, received: readonly string[]): ReviewFiles {
  const root = realPathOf(config.FILES);
  const images: string[] = [];
  const incoming: Tally = { images, texts: 0 };
  const sent = [...new Set(received)].map((agentPath) =>
    describe(basename(agentPath), savedAt(agentPath, root), root, incoming, SENT_IMAGES_MAX),
  );
  const outgoing: Tally = { images, texts: 0 };
  const shown = attachments.ready(it).map((path) => describe(basename(path), path, root, outgoing, MAX_TRIAGE_IMAGES));
  return { sent, shown, images };
}
