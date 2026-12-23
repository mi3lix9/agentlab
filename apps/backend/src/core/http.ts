// What routes and clients share over HTTP: the hub's replies (headers, gzip, the web app's files, the checks every
// route makes), Docket's ETag check, the requests the gate makes to Cloudflare Access and an app's listening port.
// `Http` is the service; the plain functions are what the code that is not on Effect yet calls.
import { ListenError, FetchError } from '@agentlab/platform/io/errors';
import { fetched } from '@agentlab/platform/io/http';
import { Context, Effect, Layer } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { NoKeys } from './errors.ts';
import { framing, readAccess } from './utils/embed.ts';
import { forwardedScheme } from './utils/forwarded.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { createGzip, gzipSync } from 'node:zlib';

// What a reply reads of the web app it serves: its build and its built files.
export interface Shell {
  readonly build: string;
  readonly static: string;
}

// The web app's build, from the meta tag its build writes into index.html: an open page that sees another one on
// /api/events or X-Hub-Build knows a newer app is out. '' when no app is built (tests, a backend run on its own).
export function buildId(staticDir: string): string {
  let html: string;
  try {
    html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  } catch {
    return '';
  }
  const m = /<meta name="hub-build" content="([^"]+)"/.exec(html);
  return m?.[1] ?? createHash('sha256').update(html).digest('hex').slice(0, 12);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', // the installable app's manifest
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

function textual(type: string): boolean {
  return type.startsWith('text/') || ['json', 'javascript', 'svg'].some((t) => type.includes(t));
}

const stringOf = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

function takesGzip(req: FastifyRequest): boolean {
  return String(req.headers['accept-encoding'] ?? '').includes('gzip');
}

// Six months, this host only: a plain-http NetBird setup never gets the header, and agent subdomains are left alone.
const HSTS = 'max-age=15552000';

// Whether the browser reached the edge over https (the edge says so; a plain-http client never sees HSTS anyway).
function overHttps(req: FastifyRequest): boolean {
  return forwardedScheme(req.headers['x-forwarded-proto']) === 'https';
}

// The headers every reply of the hub has: never cached unless asked, never framed (but by the T3 desktop's frontend, in
// embed mode: utils/embed.ts), and the app's build.
function withHeaders(
  h: Shell,
  req: FastifyRequest,
  reply: FastifyReply,
  sent: { type: string; cache: string; zipped: boolean },
): FastifyReply {
  const { Vary: varies, ...access } = readAccess({ method: req.method, url: req.url, origin: req.headers.origin });
  const vary = [textual(sent.type) ? 'Accept-Encoding' : '', varies ?? ''].filter(Boolean).join(', ');
  if (vary) reply.header('Vary', vary);
  if (sent.zipped) reply.header('Content-Encoding', 'gzip');
  if (overHttps(req)) reply.header('Strict-Transport-Security', HSTS);
  return reply
    .header('Content-Type', sent.type)
    .headers({ ...access, ...framing({ url: req.url, dest: stringOf(req.headers['sec-fetch-dest']) }) })
    .header('Cache-Control', sent.cache)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'strict-origin-when-cross-origin') // another site sees this one's origin, never a path
    .header('X-Hub-Build', h.build); // the polling page's way to see a newer app
}

// One reply with the hub's headers: gzip for a text body over 1 KB a client takes it for (or a body gzipped at build
// time).
export function send(
  h: Shell,
  req: FastifyRequest,
  reply: FastifyReply,
  code: number,
  body: string | Uint8Array,
  type = 'application/json',
  cache = 'no-store',
  gzipped = false,
): FastifyReply {
  let bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  const zipped = gzipped || (textual(type) && bytes.length > 1024 && takesGzip(req));
  if (zipped && !gzipped) bytes = gzipSync(bytes, { level: 6 });
  return withHeaders(h, req, reply.code(code), { type, cache, zipped })
    .header('Content-Length', String(bytes.length))
    .send(bytes);
}

// A preflight from the T3 desktop's origin for a readable answer: allowed for a GET; any other gets the 404 a route
// that is not there would.
export function preflight(h: Shell, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const { Vary: vary, ...access } = readAccess({ method: 'OPTIONS', url: req.url, origin: req.headers.origin });
  if (!vary) return send(h, req, reply, 404, 'not found', 'text/plain');
  const asked = stringOf(req.headers['access-control-request-headers']);
  // Chromium's Private Network Access: a page asking to reach a private address is told it may
  const privateNetwork = stringOf(req.headers['access-control-request-private-network']) === 'true';
  return reply
    .code(204)
    .headers({
      ...access,
      Vary: vary,
      ...(asked ? { 'Access-Control-Allow-Headers': asked } : {}),
      ...(privateNetwork ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
    })
    .header('Cache-Control', 'no-store')
    .send();
}

export function json(h: Shell, req: FastifyRequest, reply: FastifyReply, value: unknown, code = 200): FastifyReply {
  return send(h, req, reply, code, JSON.stringify(value ?? null));
}

// The web app's file at a path; '' when there is none.
function fileAt(root: string, path: string): string {
  try {
    const real = realpathSync(join(root, path.replace(/^\/+/, '')));
    return real.startsWith(realpathSync(root) + sep) && statSync(real).isFile() ? real : '';
  } catch {
    return '';
  }
}

// Whether a path is one of the app's pages, answered with its index.html, not a file of the build.
export function isPage(h: Shell, path: string): boolean {
  return !path.startsWith('/assets/') && !fileAt(h.static, path);
}

export function staticFile(h: Shell, req: FastifyRequest, reply: FastifyReply, path: string): FastifyReply {
  const file = fileAt(h.static, path);
  if (!file) return send(h, req, reply, 404, 'not found', 'text/plain');
  const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  // the build gzips the bundle once, so a request never compresses a megabyte of script
  const zipped = existsSync(`${file}.gz`) && takesGzip(req);
  return send(h, req, reply, 200, readFileSync(zipped ? `${file}.gz` : file), type, cache, zipped);
}

// A page of the app. Its head goes at once, so the browser fetches the app's files while the hub still reads; then the
// API's answers it opens with, by path (the web app's shared/api/first.ts takes them). `viewer` marks whose they are.
export function page(
  h: Shell,
  req: FastifyRequest,
  reply: FastifyReply,
  viewer: string,
  first: Promise<Record<string, unknown>>,
): FastifyReply {
  let index: string;
  try {
    index = readFileSync(join(h.static, 'index.html'), 'utf8');
  } catch {
    return send(h, req, reply, 404, 'The web app is not built.', 'text/plain');
  }
  const at = index.indexOf('</head>');
  const zipped = takesGzip(req);
  const out = zipped ? createGzip({ level: 6 }) : new PassThrough();
  out.write(`${index.slice(0, at)}<meta name="hub-viewer" content="${viewer}">`);
  if ('flush' in out) out.flush();
  void first
    .catch(() => ({}))
    .then((answers) => {
      if (out.destroyed) return; // the browser left
      // a '<' in an answer never ends the script or starts a tag
      const data = JSON.stringify(answers).replaceAll('<', '\\u003c');
      out.end(`<script type="application/json" id="hub-first">${data}</script>${index.slice(at)}`);
    });
  return withHeaders(h, req, reply.code(200), { type: 'text/html; charset=utf-8', cache: 'no-store', zipped }).send(
    out,
  );
}

// A refusal from a module that has its own (config.db's, the policy's).
export function isRefused(error: unknown): boolean {
  return error instanceof Error && error.name === 'Refused';
}

// A POST from another site's page is refused: its Origin must be this host.
export function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// Whether an If-None-Match names this version (weak or strong, alone or in a list).
export function unchanged(asked: string | undefined, version: string): boolean {
  if (!asked) return false;
  return asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === `"${version}"` || tag.trim() === '*');
}

const TIMEOUT_MS = 10_000; // each outgoing request, at most

export type Fetch = (url: string) => Promise<unknown>;
export type Post = (url: string, form: Record<string, string>, headers: Record<string, string>) => Promise<unknown>;
export type FetchKeys = (team: string) => Promise<unknown>; // the JWKS's `keys`

// An upstream that answered with an error status.
export class HttpStatus extends Error {
  override readonly name = 'HttpStatus';
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

type Failed = HttpStatus | FetchError;

// What a request answered, as JSON; an error status throws an HttpStatus, a request or body that failed what it failed with.
const answered = async (request: Promise<Response>): Promise<unknown> => {
  const res = await request;
  if (!res.ok) throw new HttpStatus(res.status);
  return res.json();
};

export const getJson = (url: string): Promise<unknown> =>
  answered(fetched(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }));

export const postForm = (
  url: string,
  form: Record<string, string>,
  headers: Record<string, string>,
): Promise<unknown> =>
  answered(
    fetched(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  );

export const fetchKeys = async (team: string): Promise<unknown> => {
  const body = (await getJson(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new NoKeys();
  return body.keys as unknown;
};

// What the Effect forms fail with: an HttpStatus as it is, anything else a request or body failed with a FetchError.
const failedWith =
  (url: string) =>
  (cause: unknown): Failed =>
    cause instanceof HttpStatus ? cause : new FetchError({ url, cause });

export interface HttpApi {
  send: typeof send;
  json: typeof json;
  preflight: typeof preflight;
  isPage: typeof isPage;
  staticFile: typeof staticFile;
  page: typeof page;
  isRefused: typeof isRefused;
  sameOrigin: typeof sameOrigin;
  unchanged: typeof unchanged;
  getJson(url: string): Effect.Effect<unknown, Failed>;
  postForm(url: string, form: Record<string, string>, headers: Record<string, string>): Effect.Effect<unknown, Failed>;
  // the public keys Cloudflare Access signs the team's tokens with
  fetchKeys(team: string): Effect.Effect<unknown, Failed | NoKeys>;
  // the app listening on a port (host, port) or a unix socket (path)
  serve(app: Listening, where: { host?: string; port?: number; path?: string }): Effect.Effect<void, ListenError>;
}

// What `serve` needs of a Fastify app.
export interface Listening {
  listen(options: { host?: string; port?: number; path?: string }): Promise<unknown>;
}

export class Http extends Context.Service<Http, HttpApi>()('agentlab/Http') {
  static make(): HttpApi {
    return {
      send,
      json,
      preflight,
      isPage,
      staticFile,
      page,
      isRefused,
      sameOrigin,
      unchanged,
      getJson: (url) => Effect.tryPromise({ try: () => getJson(url), catch: failedWith(url) }),
      postForm: (url, form, headers) =>
        Effect.tryPromise({ try: () => postForm(url, form, headers), catch: failedWith(url) }),
      fetchKeys: (team) =>
        Effect.tryPromise({
          try: () => fetchKeys(team),
          catch: (cause) =>
            cause instanceof NoKeys
              ? cause
              : failedWith(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)(cause),
        }),
      serve: (app, where) =>
        Effect.tryPromise({
          try: () => app.listen(where),
          catch: (cause) => new ListenError({ port: where.port ?? where.path ?? 0, cause }),
        }).pipe(Effect.asVoid),
    };
  }

  static layer: Layer.Layer<Http> = Layer.sync(Http, () => Http.make());
}
