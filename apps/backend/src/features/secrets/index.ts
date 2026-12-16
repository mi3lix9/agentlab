// The secrets feature: the files under <data>/secrets (and the optional extra folder) with their versions and the Secrets
// page, on the hub; and, on the host, the applier that puts a changed file where it is used.
import { Layer } from 'effect';
import { SecretsController } from './controller.ts';
import { SecretsService } from './service.ts';
import type { SecretsOptions } from './utils/types.ts';

// What the hub's side needs: the hub's base (`SecretsService.layer(options)` is built from the hub's options).
export const SecretsLayer = (options: SecretsOptions) =>
  Layer.mergeAll(SecretsService.layer(options), SecretsController.layer);

export { SecretsApplierService, type SecretsApplier } from './applier.service.ts';
export { SecretsController } from './controller.ts';
export { SecretRefused } from './errors.ts';
export { EXTRA_PREFIX, SecretsService, VERSIONS_KEPT } from './service.ts';
export { changes, companionKeys, readMap, type SecretsState } from './utils/apply.ts';
export { COMPANION_UID } from './utils/owner.ts';
export { effect, kinds, secrets } from './utils/page.ts';
export type { Extra, MapEntry, SecretRow, SecretStore, SecretsOptions } from './utils/types.ts';
