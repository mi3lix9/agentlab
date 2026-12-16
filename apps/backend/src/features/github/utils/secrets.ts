import { Context } from 'effect';

// The two secrets of the App; '' while one is not set.
export class GithubSecrets extends Context.Service<
  GithubSecrets,
  { readonly appId: () => string; readonly appKey: () => string }
>()('agentlab/github/GithubSecrets') {}
