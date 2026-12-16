// Bytes stored on disk per folder of a btrfs tree: after compression, each shared extent (reflinked worktrees, Docker
// layers, hard links) counted once, for the folder that reaches it first. compsize's measure, in one walk (the walk
// itself is stored.service.ts; this is what it reads out of one file).

export const TREE_SEARCH = 0xd0009411n; // BTRFS_IOC_TREE_SEARCH: _IOWR(0x94, 17, 4096 bytes)
export const KEY_SIZE = 104; // btrfs_ioctl_search_key: 7 u64, 4 u32, 4 u64
export const HEADER_SIZE = 32; // btrfs_ioctl_search_header: transid, objectid, offset (u64), type, len (u32)
export const EXTENT_SIZE = 21; // btrfs_file_extent_item up to its type: generation, ram_bytes, 3 bytes, a u16
export const EXTENT_DATA = 108;
export const INLINE = 0;
const REGULAR = EXTENT_SIZE + 4 * 8; // a regular or preallocated extent: disk_bytenr, disk_num_bytes, offset, num_bytes
const MAX = 0xffffffffffffffffn;
const BUF = 4096;

// ioctl(fd, request, buffer) -> its return value (-1 on an error); the real one is libc's, through bun:ffi.
export type Ioctl = (fd: number, request: bigint, buf: Uint8Array) => number;

// Writes the search key for inode `ino` from `offset` (file extent items only).
export function packKey(view: DataView, ino: bigint, offset: bigint): void {
  const q = [0n, ino, ino, offset, MAX, 0n, MAX];
  q.forEach((v, i) => {
    view.setBigUint64(i * 8, v, true);
  });
  view.setUint32(56, EXTENT_DATA, true); // min_type
  view.setUint32(60, EXTENT_DATA, true); // max_type
  view.setUint32(64, BUF, true); // nr_items: as many as fit
  view.setUint32(68, 0, true);
  for (let i = 0; i < 4; i++) view.setBigUint64(72 + i * 8, 0n, true);
}

// Bytes on disk of inode `ino` in `fd`'s subvolume not yet in `seen` (extent addresses), or undefined off btrfs.
export function storedBytes(fd: number, ino: bigint, seen: Set<bigint>, io: Ioctl): number | undefined {
  let total = 0;
  let offset = 0n;
  const buf = new Uint8Array(BUF);
  const view = new DataView(buf.buffer);
  for (;;) {
    buf.fill(0);
    packKey(view, ino, offset);
    if (io(fd, TREE_SEARCH, buf) < 0) return undefined;
    const found = view.getUint32(64, true);
    let pos = KEY_SIZE;
    let last = 0n;
    let inline = false;
    for (let i = 0; i < found; i++) {
      last = view.getBigUint64(pos + 16, true);
      const kind = view.getUint32(pos + 24, true);
      const size = view.getUint32(pos + 28, true);
      pos += HEADER_SIZE;
      if (kind === EXTENT_DATA) {
        if (buf[pos + 20] === INLINE) {
          inline = true;
          total += size - EXTENT_SIZE;
        } else {
          const at = view.getBigUint64(pos + EXTENT_SIZE, true);
          const length = view.getBigUint64(pos + EXTENT_SIZE + 8, true);
          if (at && !seen.has(at)) {
            seen.add(at);
            total += Number(length);
          }
        }
      }
      pos += size;
    }
    // an inline extent is a file's only one; room left for another item means none was left out
    if (!found || inline || last === MAX || BUF - pos >= HEADER_SIZE + REGULAR) return total;
    offset = last + 1n;
  }
}
