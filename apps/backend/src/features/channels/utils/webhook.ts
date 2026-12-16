// GOWA's webhook calls as the transport wants them: a Web Request over the exact bytes Fastify received (its signature
// is checked over them), and the transport's Response sent back through Fastify.
import type { FastifyReply, FastifyRequest } from 'fastify';

export function requestOf(req: FastifyRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(', '));
  const body = Buffer.isBuffer(req.body) && !['GET', 'HEAD'].includes(req.method) ? req.body : undefined;
  return new Request(`http://channels.internal${req.url}`, { method: req.method, headers, ...(body ? { body } : {}) });
}

export async function sendResponse(reply: FastifyReply, res: Response): Promise<FastifyReply> {
  for (const [name, value] of res.headers) reply.header(name, value);
  return reply.code(res.status).send(Buffer.from(await res.arrayBuffer()));
}
