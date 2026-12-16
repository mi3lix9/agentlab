// What the secrets map and the secret files are described with.
import type { Json } from '@/core/files.ts';

// One entry of secrets-map.json: what a secret file is, who uses it, what applying a change does.
export interface MapEntry extends Json {
  label?: string | undefined;
  note?: string | undefined;
  about?: string | undefined;
  how?: string | undefined;
  used_by?: string[] | undefined;
  apply?: Record<string, string>[] | undefined;
  group?: string | undefined;
  required?: boolean | undefined;
  channel_app?: string | undefined;
}

export interface Extra {
  folder: string; // '' when there is none
  map: string;
  label: string;
}

export interface SecretRow {
  name: string;
  label: string;
  note: string;
  about: string;
  how: string;
  used_by: string[];
  apply: Record<string, string>[];
  modified: number; // epoch ms
  versions: number;
  known: boolean;
  group: string;
}

export interface SecretsOptions {
  root: string; // <data>/secrets
  map: Record<string, MapEntry>;
  extra: Extra;
}

// What the rest of the hub calls the secrets through: plain calls over the Effect service (entry/hub/layers.ts); a
// refusal throws as a Refusal.
export interface SecretStore {
  readonly root: string;
  readonly extra: Extra;
  path(name: string): string;
  companionGroups(): Record<string, string>; // {file: group} of each secret a companion's owner sets
  appFile(file: string): MapEntry | undefined; // what a chat app's secret file on a channel is
  missingRequired(name: string, app: string): string[]; // required files of the app's channels left unset
  secretsMap(): Record<string, MapEntry>; // {file name: what it is}, spelled out per companion and channel
  all(): SecretRow[];
  value(name: string): string;
  versions(name: string): string[];
  save(name: string, text: string, create?: boolean): boolean; // false when nothing changed
  delete(name: string): void;
  restore(name: string, version: string): boolean;
}
