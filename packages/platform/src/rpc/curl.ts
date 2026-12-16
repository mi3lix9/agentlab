// A contract call made with curl, for a caller that runs a program instead of fetching: one inside an agent's container
// (docker exec, where its Accounts app listens on loopback), or agentctl, whose commands run synchronously. The
// headers go in on stdin, so a key never shows in a process list; the answer is read back as `invoke` reads one.
import { CallError, Failure, query, type Call, type Input, type Output } from '@agentlab/core';
import { z } from 'zod';

export interface Curl {
  argv: string[];
  stdin: string;
}

const STATUS = '\n%{http_code}'; // after the body, on a line of its own

export function curl<C extends Call>(
  spec: C,
  input: Input<C>,
  base: string,
  headers: Record<string, string>,
  timeoutS = 30,
): Curl {
  const body = spec.input.parse(input);
  const url = base + spec.path + (spec.method === 'GET' ? query(body) : '');
  const post =
    spec.method === 'POST' ? ['-H', 'content-type: application/json', '--data-binary', JSON.stringify(body)] : [];
  return {
    argv: ['curl', '-sS', '--max-time', String(timeoutS), '-H', '@-', ...post, '-w', STATUS, url],
    stdin: Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\n`)
      .join(''),
  };
}

// What curl printed (exit `code`): the call's answer, or the CallError `invoke` would throw.
export function answer<C extends Call>(spec: C, code: number, out: string): Output<C> {
  const cut = out.lastIndexOf('\n');
  const status = Number(out.slice(cut + 1).trim());
  if (code !== 0 || cut < 0 || !status) throw new CallError(0, `unreachable: ${out.trim().slice(-200)}`, spec.path);
  const text = out.slice(0, cut);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (status < 200 || status >= 300) {
    const failed = Failure.safeParse(json);
    const why = failed.success ? failed.data : { error: text.slice(0, 300), offer: undefined };
    throw new CallError(status, why.error, spec.path, why.offer);
  }
  const parsed = spec.output.safeParse(json);
  if (!parsed.success) {
    throw new CallError(502, `the answer broke the contract: ${z.prettifyError(parsed.error)}`, spec.path);
  }
  return parsed.data as Output<C>;
}
