import { Context } from 'effect';

// Where Docket tells the hub of a notice: the hub's internal address on the network they share.
export class InboxHubAddress extends Context.Service<InboxHubAddress, { readonly base: string }>()(
  'agentlab/inbox/InboxHubAddress',
) {}
