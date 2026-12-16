// The cases feature: a conversation the companion follows as a case. Its private and copy threads (utils/cases.ts), the
// copy kept of a thread elsewhere (utils/mirror.ts, and for Slack utils/slack-mirror.ts), the summary and title written
// for a long case (utils/summary.ts), the owner's errands (utils/errands.ts), the requests others make of the companion
// (utils/requests.ts), the inbox the owner is told of (utils/inbox.ts) and vacation mode, which answers for the owner
// while they are away (utils/vacation.ts, its replies utils/vacation-reply.ts).
import { CasesService } from './service.ts';

// What the cases need from the process: nothing, a case reads only what the tasks hold.
export const CasesLayer = CasesService.layer;

export { CasesService } from './service.ts';
export * as cases from './utils/cases.ts';
export * as errands from './utils/errands.ts';
export * as inbox from './utils/inbox.ts';
export * as mirror from './utils/mirror.ts';
export * as requests from './utils/requests.ts';
export * as summary from './utils/summary.ts';
export { threadCase } from './utils/thread.ts';
export * as vacation from './utils/vacation.ts';
export * as vacationDigest from './utils/vacation-digest.ts';
export * as vacationReply from './utils/vacation-reply.ts';
export * as vacationTeam from './utils/vacation-team.ts';

// Slack's copies of a thread: loaded only when Slack is attached, as it needs the Slack transport.
export const loadSlackMirror = () => import('./utils/slack-mirror.ts');
