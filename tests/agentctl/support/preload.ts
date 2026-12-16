// Preloaded after tests/support/guard.ts (bunfig.toml): agentctl's output (OUT) is emptied after every test file.
import { onFileDone } from '#tests/support/guard.ts';
import { OUT } from '#agentctl/src/core/util.ts';

onFileDone(() => {
  OUT.reset();
});
