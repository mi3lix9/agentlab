// How following a changes feed fails, as a tagged error (what callers branch on) carrying an evlog structured error
// (what the log says: why, and how to fix it).
import { Data } from 'effect';
import { defineErrorCatalog, type EvlogError } from 'evlog';

export const ChangesErrors = defineErrorCatalog('changes', {
  FEED_UNREACHABLE: {
    message: "A service's changes feed could not be followed",
    status: 503,
    why: 'The service did not answer, refused the stream or dropped it, mostly because it is restarting',
    fix: 'Nothing to do: it is followed again on its own. If it lasts, check that the service runs.',
  },
});

export class FeedUnreachable extends Data.TaggedError('FeedUnreachable')<{
  why: string;
  message: string;
  cause: EvlogError;
}> {
  static of(why: string) {
    const cause = ChangesErrors.FEED_UNREACHABLE({ why: `${ChangesErrors.FEED_UNREACHABLE.why}: ${why}` });
    return new FeedUnreachable({ why, message: why, cause });
  }
}
