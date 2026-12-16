// A companion's routing page: where its notices go, its rules and its instructions. All of them are its owner's alone.
import { Context, Effect, Layer } from 'effect';
import { COMPANION_OWN, route, type Route } from '@/features/display/index.ts';
import {
  companionRouting,
  companionRoutingTry,
  deleteRule,
  instructionsOf,
  moveRule,
  saveRule,
  setInstructions,
  setNotice,
} from './utils/rules.ts';

const NAME = '/api/companions/([\\w-]+)';
const SETTINGS = COMPANION_OWN(['companion.settings']);

export class RoutingRulesController extends Context.Service<
  RoutingRulesController,
  { readonly routes: readonly Route[] }
>()('agentlab/routing-rules/RoutingRulesController', {
  make: Effect.sync(() => ({
    routes: [
      route('GET', `${NAME}/routing`, SETTINGS, (v, m) => companionRouting(v, m[0] ?? '')),
      route('GET', `${NAME}/instructions`, SETTINGS, (v, m) => instructionsOf(v.services, m[0] ?? '')),
      route('POST', `${NAME}/routing/try`, SETTINGS, (v, m, b) => companionRoutingTry(v, m[0] ?? '', b)),
      route('POST', `${NAME}/notice`, SETTINGS, (v, m, b) => setNotice(v.services, v.ctx, m[0] ?? '', b)),
      route('POST', `${NAME}/rule`, SETTINGS, (v, m, b) => saveRule(v.services, v.ctx, m[0] ?? '', b)),
      route('POST', `${NAME}/rule-delete`, SETTINGS, (v, m, b) => deleteRule(v.services, m[0] ?? '', b)),
      route('POST', `${NAME}/rule-move`, SETTINGS, (v, m, b) => moveRule(v.services, m[0] ?? '', b)),
      route('POST', `${NAME}/instructions`, SETTINGS, (v, m, b) => setInstructions(v.services, v.ctx, m[0] ?? '', b)),
    ],
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
