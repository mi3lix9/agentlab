// The Services and Configs pages' routes: the stacks' containers (restart, logs) and their rendered compose files.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/features/display/index.ts';
import { act, config, configs, logs, services } from './utils/screens.ts';

export class StacksController extends Context.Service<StacksController, { readonly routes: readonly Route[] }>()(
  'agentlab/stacks/StacksController',
  {
    make: Effect.sync(() => ({
      routes: [
        route('GET', '/api/services', 'page.services', (v) => services(v)),
        route('GET', '/api/logs', 'page.services', (v, _m, q) => logs(v, str(q['name']))),
        route('GET', '/api/configs', 'page.config', (v) => configs(v)),
        route('GET', '/api/config', 'page.config', (v, _m, q) => config(v, str(q['id']))),
        route('POST', '/api/services/(restart|logs)', 'page.services', (v, m, b) => act(v, m[0] ?? '', b)),
      ],
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
