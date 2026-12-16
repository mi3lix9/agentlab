// The routing-rules feature, the hub's side: what a companion's owner chose for where its notices go, its routing rules
// and its instructions, kept in the companion's config.db (the hub is its one writer, the companion reads it).
import { Layer } from 'effect';
import { RoutingRulesController } from './controller.ts';
import { RoutingRulesService } from './service.ts';

// What the routing rules need from the process: nothing, each companion's config.db is its data folder's.
export const RoutingRulesLayer = Layer.mergeAll(RoutingRulesService.layer, RoutingRulesController.layer);

export { RoutingRulesController } from './controller.ts';
export { CONFIG_STEP, migrate, migrationsFile, type MigrateEnv } from './migrations/config-db.ts';
export { Refused } from './errors.ts';
export {
  RoutingRulesRepository,
  type Json,
  type LegacyFeature,
  type LegacySetting,
  type RoutingRulesStore,
} from './repository.ts';
export { RoutingRulesService, type RoutingRulesApi } from './service.ts';
export {
  companionRouting,
  companionRoutingTry,
  deleteRule,
  moveRule,
  saveRule,
  setInstructions,
  setNotice,
} from './utils/rules.ts';
export type { Broken, Routing } from './utils/policy.ts';
