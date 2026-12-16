// A port: what issues (and the comments over them) need of the companions, which lean on the issues' own features. The
// entry provides it from the companions' view.
import { Context, Layer } from 'effect';
import type { CompanionViewApi } from '@/features/companions/index.ts';

type Api = Pick<CompanionViewApi, 'companionsOf' | 'reposOf' | 'agentSets'>;

export class IssuesCompanionsService extends Context.Service<IssuesCompanionsService, Api>()(
  'agentlab/issues/IssuesCompanionsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<IssuesCompanionsService> => Layer.succeed(this, this.make(api));
}
