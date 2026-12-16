// What the Storage page's buttons ask of the host: a new measure, a cleanup, a conversion tried again, a disk image
// looked into, archived or deleted. Each answers the toast text; a Refusal carries the reason for the person.
import type { Manage } from '@agentlab/core/host';
import { Refusal } from '@/core/answer.ts';
import type { Host } from '@/core/host-client.ts';

export async function rescan(host: Host): Promise<string> {
  await host.call(() => host.api.rescan({}));
  return 'Measuring now; the breakdown updates in about a minute.';
}

export async function cleanNow(host: Host): Promise<string> {
  await host.call(() => host.api.runNow({ name: 'janitor' }));
  return 'Cleanup started; the result shows below.';
}

export async function retryConvert(host: Host, by: string, disk: string): Promise<string> {
  await host.needWatcher();
  if (!Object.hasOwn((await host.snapshot()).usage?.converts ?? {}, disk)) {
    throw new Refusal(`No conversion of the ${disk} disk to retry.`);
  }
  await host.call(() => host.api.convert({ by, disk }));
  return `Starting the ${disk} disk conversion again; the copy so far is kept.`;
}

const DISK_JOBS = {
  peek: ['disk.peek', 'Looking inside; its folders show here in a minute.'],
  delete: ['disk.remove', 'Deleting the disk; the result shows under Recent activity.'],
  archive: ['disk.archive', 'Moving the disk into the archive folder; the result shows under Recent activity.'],
} as const;

export type DiskAction = keyof typeof DISK_JOBS;

// Look inside, delete or archive a disk image no agent uses (agentctl disk peek | remove, run by the host).
export async function diskImage(host: Host, by: string, disk: string, what: DiskAction): Promise<string> {
  await host.needWatcher();
  const image = (await host.snapshot()).usage?.images.find((i) => i.person === disk);
  if (!image) throw new Refusal(`No disk image ${disk}.`);
  if (image.used)
    throw new Refusal(`The ${disk} disk is in use by an agent: only an unused disk can be opened or removed here.`);
  const [op, said] = DISK_JOBS[what];
  const job: Manage = { op, disk };
  await host.manage(by, job);
  return said;
}
