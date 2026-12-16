// cloudflared, fetched into this program's own folder so nothing has to be installed by hand: a pinned release, each
// download checked against the SHA-256 pinned here (from the release's own asset digests) before it is kept.
import { join } from 'node:path';
import { binDir } from '@/core/utils/paths.ts';

export const CLOUDFLARED_VERSION = '2026.12.0';

export interface Asset {
  file: string; // the release asset
  sha256: string; // of that file; macOS ships a .tgz, which is unpacked after the check
}

export const ASSETS: Record<string, Asset> = {
  'darwin-arm64': {
    file: 'cloudflared-darwin-arm64.tgz',
    sha256: '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60',
  },
  'darwin-x64': {
    file: 'cloudflared-darwin-amd64.tgz',
    sha256: '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7',
  },
  'linux-arm64': {
    file: 'cloudflared-linux-arm64',
    sha256: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373',
  },
  'linux-x64': {
    file: 'cloudflared-linux-amd64',
    sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  },
  'win32-x64': {
    file: 'cloudflared-windows-amd64.exe',
    sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
  },
};

export const assetFor = (platform = process.platform, arch = process.arch): Asset | undefined =>
  ASSETS[`${platform}-${arch}`];

// where the release's files are (a test points it at a server of its own)
export const releaseBase = (env = process.env): string =>
  env['AGENTLAB_LOCAL_CLOUDFLARED_BASE'] ??
  `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`;

export const cloudflaredPath = (dir = binDir(), platform = process.platform): string =>
  join(dir, `cloudflared-${CLOUDFLARED_VERSION}${platform === 'win32' ? '.exe' : ''}`);

// the files in the folder an older version left: of no use once the pinned one is in
export const outdated = (names: string[], dir: string, target: string): string[] =>
  names.filter((name) => name.startsWith('cloudflared-') && join(dir, name) !== target).map((name) => join(dir, name));
