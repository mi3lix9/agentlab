// The github feature, with the two identities that reach GitHub kept apart: the companion's GitHub App (a JWT from its id
// and key, installation tokens, REST and GraphQL: `GithubAppClient`, `GithubService`) and the agent's own `gh` sign-in
// (the argv of each `gh pr` call and how its answer reads: `pulls`, `viewed`, `checksOf`, `pullState`).
import { Layer } from 'effect';
import { GithubAppClient } from './app.client.ts';
import { GithubService } from './service.ts';

// What the feature needs from the process: GithubSecrets (the App's id and key).
export const GithubLayer = Layer.mergeAll(GithubAppClient.layer, GithubService.layer);

export {
  API,
  GithubAppClient,
  type CallOptions,
  type GitHub,
  type GithubApp,
  type Installation,
  type Repo,
} from './app.client.ts';
export { GitHubError, GitHubCallFailed } from './errors.ts';
export { GithubGhClient, type GhAnswer } from './gh.client.ts';
export { GithubService } from './service.ts';
export {
  checksOf,
  failedChecks,
  pullState,
  pulls,
  records,
  viewed,
  type Checks,
  type FailedCheck,
  type PullState,
} from './utils/gh.ts';
export { GithubSecrets } from './utils/secrets.ts';
