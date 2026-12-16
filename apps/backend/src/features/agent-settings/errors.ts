// What the agent's per-start configuration refuses.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// A config file that cannot be written as it would come out (Codex's config not TOML, the hooks file not JSON): why. The
// file is left as it was.
export class AgentConfigInvalid extends Schema.TaggedError<AgentConfigInvalid>()('AgentConfigInvalid', {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}
