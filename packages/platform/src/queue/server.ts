// The queue server every stack runs (its own, never shared across people): Valkey on a unix socket, no TCP, AOF. Its
// image is pinned in versions.json.

// valkey-server's arguments for a stack's queue: `socket` is the unix socket, `dir` holds its append-only files.
export function serverArgs(socket: string, dir: string, socketMode = '700'): string[] {
  return [
    '--port',
    '0', // no TCP at all: the socket is the only way in
    '--unixsocket',
    socket,
    '--unixsocketperm',
    socketMode,
    '--dir',
    dir,
    '--appendonly',
    'yes',
    '--appendfsync',
    'everysec',
    '--save',
    '', // AOF only
    '--maxmemory-policy',
    'noeviction', // BullMQ refuses a server that may evict its keys
  ];
}
