import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  newRequestId,
  parseRequest,
  redacted,
  writeRequest,
  type Request,
} from '#packages/platform/src/requests/index.ts';

const home = mkdtempSync(join(tmpdir(), 'home-'));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

describe('request files', () => {
  test('written 0600 by the agent, read back by the host', () => {
    const id = newRequestId(1_800_000_000_000);
    const request: Request = { id, companion: 'leafy', at: 1, action: 'secret', key: 'bot-token.txt', value: 'xoxb' };
    const path = writeRequest(home, request);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(parseRequest(basename(path), readFileSync(path))).toEqual({ ok: true, request });
    expect(redacted(request)).toEqual({ id, companion: 'leafy', at: 1, action: 'secret', key: 'bot-token.txt' });
  });

  test('every refusal says why', () => {
    const id = newRequestId();
    const name = `${id}.json`;
    expect(parseRequest('restart~companion~leafy', encode({}))).toMatchObject({ ok: false, id: undefined });
    expect(parseRequest(name, new TextEncoder().encode('{'))).toEqual({
      ok: false,
      id,
      why: 'the request is not JSON',
    });
    const other = { id: newRequestId(), companion: 'leafy', at: 1, action: 'stop' };
    expect(parseRequest(name, encode(other))).toMatchObject({
      ok: false,
      why: 'the request id does not match its file name',
    });
    const nameless = { id, companion: 'leafy', at: 1, action: 'create', displayName: ' ' };
    expect(parseRequest(name, encode(nameless))).toMatchObject({ ok: false, id });
    const outside = { id, companion: '../etc', at: 1, action: 'stop' };
    expect(parseRequest(name, encode(outside))).toMatchObject({ ok: false, id });
    expect(parseRequest(name, new Uint8Array(64 * 1024 + 1))).toEqual({
      ok: false,
      id,
      why: 'the request is too large',
    });
  });

  test('ids sort by time', () => {
    expect(newRequestId(1) < newRequestId(2)).toBe(true);
  });
});
