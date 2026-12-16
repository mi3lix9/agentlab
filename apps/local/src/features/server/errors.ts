// What the MCP server's bridge fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The server could not be started: its port is taken, or nothing could listen.
export class ServerFailed extends Schema.TaggedError<ServerFailed>()('ServerFailed', { message: Schema.String }) {}
