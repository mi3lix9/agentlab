// Root's file access inside folders an agent controls, never following its symlinks or opening its FIFOs: each path part
// is opened O_NOFOLLOW relative to the folder before it, through /proc/self/fd/<dir fd> (the openat equivalent), so an
// agent swapping a folder for a link mid-way can't send root's read or write to a host file.
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  rmdirSync,
  type Stats,
  writeSync,
} from 'node:fs';
import { edge } from '../io/edge.ts';
import * as fs from './fs.ts';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const AGENT_UID = 1000;

export interface SafeWrite {
  uid?: number; // owner (and group) of the file; default the agent's
  mode?: number; // default 0o644
}

// `from` renamed over `to` in one step (same filesystem): a hard link swapped in, a file put in place.
export function replaceFile(from: string, to: string): void {
  edge.sync(fs.rename(from, to));
}

export interface Entry {
  name: string;
  dir: boolean; // a real folder (a link to one is not)
  link: boolean;
}

const CHUNK = Buffer.alloc(1 << 20);

// All of `from` (from where it is) appended to `to`.
function pump(from: number, to: number): void {
  for (;;) {
    const n = readSync(from, CHUNK, 0, CHUNK.length, null);
    if (!n) return;
    let done = 0;
    while (done < n) done += writeSync(to, CHUNK, done, n - done);
  }
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

// Walks never go deeper than this: every level holds a folder open, and a planted deep tree mustn't run out of fds.
export const MAX_DEPTH = 128;

interface Open {
  create?: boolean;
  uid?: number;
}

// A folder already opened here (O_NOFOLLOW): only this module makes one, so a SafeFolder is always one opened safely.
class Opened {
  readonly fd: number;

  constructor(fd: number) {
    this.fd = fd;
  }
}

export class SafeFolder implements Disposable {
  private fd: number;

  // `rel` below `base` (a path, or a folder already open), each part a real folder (created, owned by `uid`, when
  // `create`); '.' and '..' are refused.
  constructor(base: string | SafeFolder | Opened, rel: string, opts: Open = {}) {
    if (base instanceof Opened) this.fd = base.fd;
    else this.fd = openSync(typeof base === 'string' ? base : `/proc/self/fd/${base.fd}/.`, DIR_FLAGS);
    try {
      for (const part of rel.split('/').filter(Boolean)) {
        if (part === '.' || part === '..') throw new Error(`bad path part '${part}'`);
        const next = this.openPart(part, opts);
        closeSync(this.fd);
        this.fd = next;
      }
    } catch (error) {
      closeSync(this.fd);
      throw error;
    }
  }

  // The folder `part` in this one opened without following a link (made, owned by `uid`, when missing and `create`).
  private openPart(part: string, opts: Open): number {
    try {
      return openSync(this.at(part), DIR_FLAGS);
    } catch (error) {
      if (code(error) !== 'ENOENT' || !opts.create) throw error;
      edge.sync(fs.mkdir(this.at(part), 0o755));
      const fd = openSync(this.at(part), DIR_FLAGS);
      fchownSync(fd, opts.uid ?? AGENT_UID, opts.uid ?? AGENT_UID);
      return fd;
    }
  }

  // A name in this folder as a path the kernel resolves from the open folder, not from its (changeable) path.
  private at(name: string): string {
    if (!name || name.includes('/') || name === '.' || name === '..') throw new Error(`bad file name '${name}'`);
    return `/proc/self/fd/${this.fd}/${name}`;
  }

  // The open folder itself as a path, for a command root runs in it (its cwd): the kernel resolves it from the fd.
  get proc(): string {
    return `/proc/${process.pid}/fd/${this.fd}`;
  }

  close(): void {
    if (this.fd >= 0) closeSync(this.fd);
    this.fd = -1;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  names(suffix = ''): string[] {
    return readdirSync(`/proc/self/fd/${this.fd}`)
      .filter((n) => n.endsWith(suffix))
      .sort();
  }

  isFile(name: string): boolean {
    try {
      return lstatSync(this.at(name)).isFile();
    } catch {
      return false;
    }
  }

  // Epoch ms of the entry itself (a link's own), 0 when it is missing.
  mtimeMs(name: string): number {
    try {
      return lstatSync(this.at(name)).mtimeMs;
    } catch {
      return 0;
    }
  }

  exists(name: string): boolean {
    try {
      lstatSync(this.at(name));
      return true;
    } catch {
      return false;
    }
  }

  // The first `limit` bytes of a regular file; undefined for a link, a FIFO, a folder or nothing.
  readBytes(name: string, limit = 65536): Uint8Array | undefined {
    let fd: number;
    try {
      fd = openSync(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const buf = new Uint8Array(limit);
      let got = 0;
      while (got < limit) {
        const n = readSync(fd, buf, got, limit - got, null);
        if (n === 0) break;
        got += n;
      }
      return buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  }

  read(name: string, limit = 65536): string | undefined {
    const bytes = this.readBytes(name, limit);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }

  // Agent-written JSON: undefined when missing or not JSON; callers check the shape.
  readJson(name: string): unknown {
    const text = this.read(name);
    if (!text) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  // Whole or not at all: a new file beside it (never a planted one), owned and moded before it is renamed over.
  write(name: string, data: string | Uint8Array, opts: SafeWrite = {}): void {
    this.put(name, (fd) => writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data), opts);
  }

  // `write` streamed from a file of root's (`src`, not in an agent's folder), for files too big to hold in memory.
  copyFrom(name: string, src: string, opts: SafeWrite = {}): void {
    const from = openSync(src, constants.O_RDONLY);
    try {
      this.put(
        name,
        (fd) => {
          pump(from, fd);
        },
        opts,
      );
    } finally {
      closeSync(from);
    }
  }

  private put(name: string, fill: (fd: number) => void, opts: SafeWrite): void {
    const tmp = `.${name}.${process.pid}.tmp`;
    const mode = opts.mode ?? 0o644;
    const uid = opts.uid ?? AGENT_UID;
    this.remove(tmp);
    const fd = openSync(
      this.at(tmp),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    try {
      fill(fd);
      fchownSync(fd, uid, uid);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    edge.sync(fs.rename(this.at(tmp), this.at(name)));
  }

  writeJsonFile(name: string, value: unknown, opts: SafeWrite = {}): void {
    this.write(name, JSON.stringify(value), opts);
  }

  // Gone if it was there; a folder, or one root may not remove, is left as it is.
  remove(name: string): void {
    try {
      edge.sync(fs.unlink(this.at(name)));
    } catch (error) {
      if (!['ENOENT', 'EISDIR', 'EPERM', 'EACCES'].includes(code(error) ?? '')) throw error;
    }
  }
  // A name in this folder as a path the kernel resolves through the open folder, for calls that take a path.
  path(name: string): string {
    return this.at(name);
  }

  // `from` renamed to `to` in this folder; neither name is followed if it is a link.
  rename(from: string, to: string): void {
    edge.sync(fs.rename(this.at(from), this.at(to)));
  }

  // The open folder's own owner, mode and times.
  stat(): Stats {
    return fstatSync(this.fd);
  }

  // The entry itself (a link's own), undefined when it is missing.
  lstat(name: string): Stats | undefined {
    return lstatSync(this.at(name), { throwIfNoEntry: false });
  }

  // What is in the folder, by name; a link is never a folder, whatever it points to.
  entries(): Entry[] {
    return readdirSync(`/proc/self/fd/${this.fd}`, { withFileTypes: true })
      .map((e) => ({ name: e.name, dir: e.isDirectory(), link: e.isSymbolicLink() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  // The folder `name` in this one, opened without following a link.
  folder(name: string, opts: Open = {}): SafeFolder {
    return new SafeFolder(new Opened(this.openPart(name, opts)), '');
  }

  // A folder `name` here, made if missing, its owner and mode set through its open handle (never through a link).
  makeFolder(name: string, uid: number, gid: number, mode: number): void {
    try {
      edge.sync(fs.mkdir(this.at(name), 0o700));
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
    }
    const fd = openSync(this.at(name), DIR_FLAGS);
    try {
      fchownSync(fd, uid, gid);
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
  }

  // `name` gone with all it holds, walked through open folders so a link is removed, never followed; -> bytes freed
  // (a file linked elsewhere too frees nothing). What lies deeper than MAX_DEPTH is left, and so its folders.
  removeTree(name: string): number {
    const st = this.lstat(name);
    if (!st) return 0;
    return st.isDirectory() ? this.removeFolder(name, MAX_DEPTH) : this.unlinkFreed(name, MAX_DEPTH);
  }

  private removeFolder(name: string, depth: number): number {
    if (depth <= 0) return 0;
    let sub: SafeFolder;
    try {
      sub = this.folder(name);
    } catch (error) {
      if (code(error) === 'ENOENT') return 0;
      if (code(error) === 'ENOTDIR' || code(error) === 'ELOOP') return this.unlinkFreed(name, depth); // no longer one
      throw error;
    }
    let freed = 0;
    try {
      for (const e of readdirSync(`/proc/self/fd/${sub.fd}`, { withFileTypes: true })) {
        freed += e.isDirectory() ? sub.removeFolder(e.name, depth - 1) : sub.unlinkFreed(e.name, depth - 1);
      }
    } finally {
      sub.close();
    }
    try {
      rmdirSync(this.at(name));
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(code(error) ?? '')) throw error;
    }
    return freed;
  }

  // `name` unlinked (never followed) -> the space it gave back: none when it was linked elsewhere too or not removed.
  private unlinkFreed(name: string, depth: number): number {
    const st = this.lstat(name);
    try {
      edge.sync(fs.unlink(this.at(name)));
    } catch (error) {
      if (code(error) === 'EISDIR') return this.removeFolder(name, depth); // became a folder since it was listed
      if (['ENOENT', 'EPERM', 'EACCES'].includes(code(error) ?? '')) return 0;
      throw error;
    }
    return st?.nlink === 1 ? st.blocks * 512 : 0;
  }

  // Everything below this folder, then the folder itself, handed to `uid`:`gid` through open handles (deepest first, so
  // the owner can't reach in before it is done); a link, and what lies deeper than MAX_DEPTH, is skipped. -> entries
  // changed.
  chownTree(uid: number, gid = uid, depth = MAX_DEPTH): number {
    let n = 0;
    for (const e of this.entries()) {
      if (e.link) continue;
      if (e.dir) {
        if (depth <= 1) continue;
        try {
          using sub = this.folder(e.name);
          n += sub.chownTree(uid, gid, depth - 1);
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code(error) ?? '')) throw error;
        }
        continue;
      }
      const fd = this.openFile(e.name);
      if (fd === undefined) continue;
      try {
        fchownSync(fd, uid, gid);
        n++;
      } finally {
        closeSync(fd);
      }
    }
    fchownSync(this.fd, uid, gid);
    return n + 1;
  }

  // A regular file here opened for reading (never a link, a FIFO or a folder), undefined otherwise; the caller closes it.
  openFile(name: string): number | undefined {
    let fd: number;
    try {
      fd = openSync(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    if (fstatSync(fd).isFile()) return fd;
    closeSync(fd);
    return undefined;
  }

  // A regular file here copied to root's `dst` (written new, mode 0600); false when it is missing or not a plain file.
  copyTo(name: string, dst: string): boolean {
    const from = this.openFile(name);
    if (from === undefined) return false;
    try {
      const to = openSync(dst, 'w', 0o600);
      try {
        pump(from, to);
      } finally {
        closeSync(to);
      }
    } finally {
      closeSync(from);
    }
    return true;
  }
}
