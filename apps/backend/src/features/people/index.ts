// The people feature: the cluster's people, with their handles and names in Docket and as the owners of hub.db's rows.
import { Effect, Layer } from 'effect';
import { BoardsPeopleService } from '@/features/boards/index.ts';
import { PeopleController } from './controller.ts';
import { PeopleService } from './service.ts';
import { PeopleViewerController } from './viewer.controller.ts';

// Docket's side: the people, their handles, their route and the viewer of a request. It needs the Docket service and
// the database.
export const PeopleLayer = Layer.mergeAll(PeopleService.layer, PeopleController.layer, PeopleViewerController.layer);

// The port the boards declare, as the people fill it.
export const PeoplePortsLayer = Layer.effect(
  BoardsPeopleService,
  Effect.map(PeopleService, (p) => BoardsPeopleService.make({ inCluster: p.inCluster, person: p.person })),
).pipe(Layer.provide(PeopleService.layer));

export { PeopleController } from './controller.ts';
export { PeopleViewerController } from './viewer.controller.ts';
export { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
export { PeopleOwnersRepository } from './owners.repository.ts';
export { PeopleRepository, type PersonRow } from './repository.ts';
export { imports, rowOwners } from './schema.ts';
export { PeopleService } from './service.ts';
export { peopleOf } from './utils/cluster.ts';
export { people } from './docket.schema.ts';
