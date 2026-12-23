// The outbox feature: everything that goes to the owner or out for an agent. What an agent may hand over (gate.ts: the
// item types and "to" words, which files may leave), its items checked and recorded and delivered as jobs
// (utils/outbox.ts, jobs.ts), the folders they are read from (OutboxFolderService, OutboxService), and where a message to
// the owner goes (notices: the policy picks the app).
import { Layer } from 'effect';
import { OutboxJobs } from './jobs.ts';
import { OutboxService } from './service.ts';

// What the outbox needs from the companion: the folder its agents' outboxes are under.
export const OutboxLayer = (root: string) => Layer.mergeAll(OutboxService.layer(root), OutboxJobs.layer);

export * as gate from './utils/gate.ts';
export { useHost as useOutboxHost, type Host as OutboxHost } from './utils/host.ts';
export { DeliverData, OUTBOX_QUEUE, deliverId, deliverJob } from './utils/deliver.ts';
export { OutboxFolderService, type OutboxFolders, type Swept } from './folder.service.ts';
export { OutboxJobs } from './jobs.ts';
export { OutboxService } from './service.ts';
export * as notices from './utils/notices.ts';
export * as outbox from './utils/outbox.ts';
