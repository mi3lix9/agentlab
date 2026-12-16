// Serving a contract's call with Fastify: the input is validated before the handler runs (400 otherwise) and the
// output after (a handler that breaks the contract is a 500, never a wrong answer).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { CallError, Failure, type Call, type Output } from '@agentlab/core/rpc';
import { logger } from '../log/index.ts';

const log = logger('contracts');

// Where an unexpected error is written when the service gives no logger: one line through the platform's logger.
export function logUnexpected(where: string, error: unknown): void {
  const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
  log.error(where, text);
}

// What a zod error found, one `path: message` per issue.
export function issuesText(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues.map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('; ');
}

// A response that broke its contract is logged with what was wrong in it, not only where it was thrown.
function withIssues(error: unknown): unknown {
  if (!(error instanceof Error) || !isResponseSerializationError(error)) return error;
  return new Error(`${error.method} ${error.url} broke its contract: ${issuesText(error.cause)}`, { cause: error });
}

// `onError` gets the route and the error of every unexpected failure (the one answered as a 500) before it is answered.
export function useContracts(
  app: FastifyInstance,
  onError: (where: string, error: unknown) => void = logUnexpected,
): void {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((error: unknown, req, reply) => {
    if (error instanceof CallError) {
      const offer = error.offer ? { offer: error.offer } : {};
      return reply.code(error.status || 502).send({ error: error.message, ...offer });
    }
    const fastifyError = error as { statusCode?: number; validation?: unknown; message?: string };
    if (fastifyError.validation) return reply.code(400).send({ error: fastifyError.message ?? 'bad request' });
    const status = fastifyError.statusCode ?? 500;
    if (status >= 500) onError(`${req.method} ${req.routeOptions.url ?? req.url}`, withIssues(error));
    return reply.code(status).send({ error: status < 500 ? (fastifyError.message ?? 'refused') : 'internal error' });
  });
}

export type Handler<C extends Call> = (
  input: z.output<C['input']>,
  req: FastifyRequest,
  reply: FastifyReply,
) => Promise<Output<C> | z.input<C['output']>>;

export function serve<C extends Call>(app: FastifyInstance, spec: C, handler: Handler<C>): void {
  const where = spec.method === 'GET' ? 'querystring' : 'body';
  app.withTypeProvider<ZodTypeProvider>().route({
    method: spec.method,
    url: spec.path,
    schema: { [where]: spec.input, response: { 200: spec.output, '4xx': Failure, '5xx': Failure } },
    handler: async (req, reply) => {
      const input: unknown = spec.method === 'GET' ? req.query : req.body;
      return handler(input as z.output<C['input']>, req, reply);
    },
  });
}

// A refusal a handler throws: its status and message reach the caller as a Failure.
export function refuse(status: number, message: string, offer?: Record<string, unknown>): CallError {
  return new CallError(status, message, '', offer);
}
