// The Cloudflare steps' shared types and constants.
import type { Failed, TimeoutExpired } from '@/core/util.ts';
import type { ApiError } from '@/features/network/errors.ts';

export const API = 'https://api.cloudflare.com/client/v4';
export const EDGE = 'http://127.0.0.1:8088';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type PermissionKey = 'tunnels' | 'dns' | 'access' | 'idps' | 'org' | 'routes' | 'devices';
export type Severity = 'error' | 'warning' | 'info';
export type Fact = [id: string, ok: boolean, message: string, fix: string, severity: Severity]; // a doctor check
export type IngressState = 'private' | 'public' | '';
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

// What a step can fail with: a refused call, a thing for the person to fix (Failed, Needs) or a command that timed out.
export type NetworkFailure = ApiError | Failed | TimeoutExpired;
