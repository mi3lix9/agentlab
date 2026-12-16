// The posts feature: what the companion posts for the owner and others to answer. Posts waiting for the owner's say
// (utils/posts.ts), the polls it runs (utils/polls.ts; PostsService keeps them in companion.db for the hub) and the
// product updates it drafts (utils/drafts.ts).
import { Layer } from 'effect';
import { PostsService } from './service.ts';

// What the posts need from the process: the companion's database.
export const PostsLayer = Layer.mergeAll(PostsService.layer);

export { pollOptions, pollVoters, polls as pollsTable } from './schema.ts';
export { PostsRepository } from './repository.ts';
export { PostsService } from './service.ts';
export * as drafts from './utils/drafts.ts';
export * as polls from './utils/polls.ts';
export * as posts from './utils/posts.ts';
