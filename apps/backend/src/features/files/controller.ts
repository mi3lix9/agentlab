// File routes (contracts' `docketFiles`): raw, bytes in and out, each for whoever can read the board that shows the file.
import { docketFiles, UPLOAD_MAX } from '@agentlab/core/docket';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { FilesService } from './service.ts';
import { fileHeaders, type Served } from './utils/serve.ts';

const REFUSED = {
  BoardNotFound: 404,
  BoardForbidden: 403,
  BoardRefused: 400,
  IssueNotFound: 404,
  IssueForbidden: 403,
  IssueRefused: 400,
  FileNotFound: 404,
  FileForbidden: 403,
  FileRefused: 400,
  FileTooLarge: 413,
  FileUnsupported: 415,
  FileUnreachable: 502,
} as const;

export class FilesController extends Context.Service<
  FilesController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/files/FilesController') {
  static readonly make = Effect.gen(function* make() {
    const files = yield* FilesService;
    const answer = yield* Answer;
    const run = yield* Runner;
    const queryOf = <S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> => {
      const parsed = schema.safeParse(req.query);
      if (!parsed.success) throw refuse(400, z.prettifyError(parsed.error));
      return parsed.data;
    };
    const send = (reply: FastifyReply, f: Served) => reply.code(200).headers(fileHeaders(f)).send(Buffer.from(f.bytes));
    return {
      routes: (app, viewer) => {
        app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
          done(null, body);
        });
        app.get(docketFiles.linear.path, (req, reply) => {
          const who = viewer(req);
          const i = queryOf(docketFiles.linear.input, req);
          const work = Effect.map(files.linearFile(who, i.board, i.url), (f) => send(reply, f));
          return run.promise(answer.answeredWith('docket.files.linear', work, REFUSED));
        });
        app.get(docketFiles.attachment.path, (req, reply) => {
          const who = viewer(req);
          const i = queryOf(docketFiles.attachment.input, req);
          const work = Effect.map(files.attachment(who, i.id), (f) => send(reply, f));
          return run.promise(answer.answeredWith('docket.files.attachment', work, REFUSED));
        });
        app.post(docketFiles.upload.path, { bodyLimit: UPLOAD_MAX }, (req) => {
          const who = viewer(req);
          const i = queryOf(docketFiles.upload.input, req);
          if (!Buffer.isBuffer(req.body)) throw refuse(415, 'Send the file’s bytes as the body.');
          const work = Effect.map(files.upload(who, i, new Uint8Array(req.body)), (up) =>
            docketFiles.upload.output.parse(up),
          );
          return run.promise(answer.answeredWith('docket.files.upload', work, REFUSED));
        });
      },
    } satisfies FilesController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(FilesService.layer, Answer.layer)),
  );
}
