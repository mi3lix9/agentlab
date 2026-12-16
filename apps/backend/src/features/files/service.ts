// Files on boards: an upload's bytes and the images of issues imported from Linear, each served only to whoever can read
// a board that shows it; the Linear ones fetched from Linear's upload host alone with the board's key.
import { randomBytes } from 'node:crypto';
import { UPLOAD_MAX, linearUpload, type Uploaded } from '@agentlab/core/docket';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import {
  BoardsAccessService,
  BoardsService,
  type BoardForbidden,
  type BoardNotFound,
  type PersonWho,
} from '@/features/boards/index.ts';
import {
  IssuesEditService,
  IssuesService,
  type IssueForbidden,
  type IssueNotFound,
  type IssueRefused,
} from '@/features/issues/index.ts';
import { LinearKeysService } from '@/features/linear/index.ts';
import { FileNotFound, FileRefused, FileTooLarge, FileUnsupported, type FileUnreachable } from './errors.ts';
import { FilesLinearClient } from './linear.client.ts';
import { FilesRepository } from './repository.ts';
import { linearFile } from './utils/linear.ts';
import { attachmentPath } from './utils/paths.ts';
import { served, type Served } from './utils/serve.ts';
import { safeName, sniff } from './utils/sniff.ts';
import type { UploadInput } from './utils/types.ts';

export class FilesService extends Context.Service<
  FilesService,
  {
    // a Linear upload the board shows (or that was uploaded to it), for someone who can read the board
    readonly linearFile: (
      who: PersonWho,
      boardRef: string,
      raw: string,
    ) => Effect.Effect<
      Served,
      BoardNotFound | BoardForbidden | FileRefused | FileNotFound | FileTooLarge | FileUnreachable
    >;
    // an upload, for someone who can read its board, or a board it was carried to with its issue
    readonly attachment: (who: PersonWho, id: string) => Effect.Effect<Served, FileNotFound>;
    // a file for the board's Markdown, kept here; on a board synced with Linear also sent to Linear (its Markdown then
    // names Linear's address, so it shows there too) and, given an issue the person can change, added to it as an
    // attachment
    readonly upload: (
      who: PersonWho,
      input: UploadInput,
      bytes: Uint8Array,
    ) => Effect.Effect<
      Uploaded,
      | BoardNotFound
      | BoardForbidden
      | IssueNotFound
      | IssueForbidden
      | IssueRefused
      | FileNotFound
      | FileRefused
      | FileTooLarge
      | FileUnsupported
      | FileUnreachable
    >;
    // a deleted board's files, off the disk; how many went
    readonly forgetBoard: (board: string) => Effect.Effect<number>;
  }
>()('agentlab/files/FilesService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const repo = yield* FilesRepository;
    const client = yield* FilesLinearClient;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const issueEdit = yield* IssuesEditService;
    const keys = yield* LinearKeysService;
    return {
      linearFile: (who, boardRef, raw) =>
        Effect.gen(function* serving() {
          const board = yield* access.boardFor(who, boardRef, 'viewer');
          const url = linearUpload(raw);
          if (!url) return yield* Effect.fail(new FileRefused({ message: 'Only Linear’s uploads are fetched.' }));
          const kept = yield* repo.cached(url.href);
          if (kept?.board !== board.id && !(yield* repo.boardShows(board.id, url.href))) {
            return yield* Effect.fail(new FileNotFound({ message: 'No such file on this board.' }));
          }
          const keptBytes = kept && (yield* repo.cachedBytes(kept));
          if (kept && keptBytes) return served(keptBytes, kept.type, kept.name);
          const key = yield* keys.keyOf(board.id);
          if (!key) {
            return yield* Effect.fail(
              new FileNotFound({ message: 'This board has no Linear key to fetch that file with.' }),
            );
          }
          const bytes = yield* client.fetchFile(key, url);
          const { type, name } = linearFile(url, bytes);
          yield* repo.saveCached(
            { url: url.href, type, name, size: bytes.length, at: now(), board: '', upload: '' },
            bytes,
          );
          return served(bytes, type, name);
        }),
      attachment: (who, id) =>
        Effect.gen(function* attachment() {
          const none = new FileNotFound({ message: 'No such file.' });
          const found = yield* repo.upload(id);
          if (!found) return yield* Effect.fail(none);
          for (const { board } of yield* boards.boardsOf(who.email)) {
            if (board.id === found.meta.board || (yield* repo.boardShows(board.id, attachmentPath(id)))) {
              return served(found.bytes, found.meta.type, found.meta.name);
            }
          }
          return yield* Effect.fail(none);
        }),
      upload: (who, input, bytes) =>
        Effect.gen(function* upload() {
          const board = yield* access.boardFor(who, input.board, 'viewer');
          const issue = input.issue ? (yield* issues.issueFor(who, input.issue, 'read')).issue : undefined;
          if (issue && issue.board !== board.id) {
            return yield* Effect.fail(new FileNotFound({ message: 'No such issue on this board.' }));
          }
          if (!bytes.length) return yield* Effect.fail(new FileRefused({ message: 'The file is empty.' }));
          if (bytes.length > UPLOAD_MAX) {
            return yield* Effect.fail(new FileTooLarge({ message: 'A file is at most 10 MB.' }));
          }
          const type = sniff(bytes);
          if (!type) {
            return yield* Effect.fail(
              new FileUnsupported({
                message: 'Only images (PNG, JPEG, GIF, WebP, AVIF, HEIC) and PDFs can be attached.',
              }),
            );
          }
          const name = safeName(input.name, type);
          const id = yield* Effect.sync(() => randomBytes(16).toString('hex'));
          const key = board.linear.on ? yield* keys.keyOf(board.id) : '';
          const address = key ? yield* client.sendFile(key, type, name, bytes) : '';
          yield* repo.saveUpload(
            id,
            { board: board.id, type, name, size: bytes.length, at: now(), by: who.email, linear: address },
            bytes,
          );
          if (address) {
            yield* repo.saveCached({
              url: address,
              type,
              name,
              size: bytes.length,
              at: now(),
              board: board.id,
              upload: id,
            });
          }
          const url = address || attachmentPath(id);
          let attached = false;
          if (address && issue?.linearId && (yield* access.issueLevel(who, issue, board)) === 'work') {
            yield* issueEdit.addLink(who, issue.id, address, name);
            attached = true;
          }
          const markdown = type === 'application/pdf' ? `[${name}](${url})` : `![${name}](${url})`;
          return { id, name, type, size: bytes.length, url, markdown, attached };
        }),
      forgetBoard: repo.forgetBoard,
    } satisfies FilesService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(FilesRepository.layer, FilesLinearClient.layer)),
  );
}
