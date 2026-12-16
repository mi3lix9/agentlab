// How the agent's one read-only model call is made: the command of each provider, and what it answers when none can.
import { basename, extname, sep } from 'node:path';
import type { Effort } from '@agentlab/core/models';
import { isRecord } from '@agentlab/platform/utils/json';

export interface TriageAnswer {
  ok: boolean;
  text: string;
}

// The images a call may carry: by file type, and no larger than the models take.
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
export const IMAGE_MAX = 3 * 1024 * 1024;

export interface TriageImage {
  path: string;
  mime: string;
  data: Buffer;
}

// The file reads loadImages makes, given by the caller.
export interface ImageFiles {
  realPath: (path: string) => string;
  read: (path: string) => Buffer;
}

// The images at `paths`, read: each a file of an image type, under `root`, within the size cap; else why not.
export function loadImages(
  root: string,
  paths: readonly string[],
  files: ImageFiles,
): { images: TriageImage[] } | { error: string } {
  const images: TriageImage[] = [];
  for (const raw of paths) {
    try {
      const path = files.realPath(raw);
      const mime = IMAGE_TYPES[extname(path).toLowerCase()];
      if (!path.startsWith(files.realPath(root) + sep) || !mime)
        return { error: `${basename(raw)} is not an image the call may read` };
      const data = files.read(path);
      if (data.length > IMAGE_MAX) return { error: `${basename(raw)} is too large` };
      images.push({ path, mime, data });
    } catch {
      return { error: `${basename(raw)} could not be read` };
    }
  }
  return { images };
}

// no MCP servers, settings, tools or saved session: about 2 s instead of 4-7. With images the prompt goes in as one
// stream-json message (a plain prompt has no way to carry them), and the answer comes back as stream-json too.
export const claudeArgv = (model: string, level: string | undefined, images = false): string[] => [
  'claude',
  '-p',
  '--model',
  model,
  ...(level ? ['--effort', level] : []),
  '--max-turns',
  '1',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--tools',
  '',
  '--no-session-persistence',
  ...(images ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : []),
];

// The one user message Claude reads on stdin when images go with the prompt.
export const claudeInput = (prompt: string, images: readonly TriageImage[]): string =>
  JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...images.map((i) => ({
          type: 'image',
          source: { type: 'base64', media_type: i.mime, data: i.data.toString('base64') },
        })),
      ],
    },
  });

// What a stream-json call answered: its result line.
export function claudeResult(stdout: string): TriageAnswer {
  for (const line of stdout.trim().split('\n').toReversed()) {
    try {
      const msg: unknown = JSON.parse(line);
      if (!isRecord(msg) || msg['type'] !== 'result') continue;
      const text = typeof msg['result'] === 'string' ? msg['result'].trim() : '';
      return { ok: msg['is_error'] !== true && Boolean(text), text };
    } catch {
      continue;
    }
  }
  return { ok: false, text: '' };
}

export const codexArgv = (
  model: string,
  level: string | undefined,
  out: string,
  images: readonly TriageImage[] = [],
): string[] => [
  'codex',
  'exec',
  '--skip-git-repo-check',
  '--ephemeral',
  '-s',
  'read-only',
  ...images.flatMap((i) => ['-i', i.path]),
  '-m',
  model,
  ...(level ? ['-c', `model_reasoning_effort="${level}"`] : []),
  '-o',
  out,
  '-',
];

// The drivers that have a headless call above.
export const HEADLESS: readonly string[] = ['claudeAgent', 'codex'];

// The effort a call runs at: the one asked for, else the lowest for the quick tier.
export const effortFor = (asked: string, effort: Effort | undefined): Effort | undefined =>
  effort ?? (asked === 'quick' ? 'lowest' : undefined);
