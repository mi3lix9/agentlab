// What the agent's MCP side refuses: Codex's config would not parse or write, a tool's request that can't be done (told to
// the agent in words), and an answer that never came.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class CodexConfigRefused extends Schema.TaggedError<CodexConfigRefused>()('CodexConfigRefused', {
  message: Schema.String,
}) {}

export class McpRefused extends Schema.TaggedError<McpRefused>()('McpRefused', { message: Schema.String }) {}

export class McpUnanswered extends Schema.TaggedError<McpUnanswered>()('McpUnanswered', {
  message: Schema.String,
}) {}
