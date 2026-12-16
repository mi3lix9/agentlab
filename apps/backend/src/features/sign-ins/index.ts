// The sign-ins feature: the agent's sign-ins (each official CLI's login in a tmux session), onboarding, the account
// pool, and the hub's Accounts page with its buttons.
import { Layer } from 'effect';
import { SignInsController } from './controller.ts';
import { SignInsService } from './service.ts';

// What the Accounts entry needs: the agent's context and its index queue.
export const SignInsLayer = SignInsController.layer.pipe(Layer.provideMerge(SignInsService.layer));

export { SignInsCardService } from './card.service.ts';
export { SignInsController } from './controller.ts';
export { NoSuchSignIn, UnknownAction } from './errors.ts';
export { SignInsService } from './service.ts';
export { cardOf } from './utils/card.ts';
export { openCallback } from './utils/callback.ts';
export * as onboarding from './utils/onboarding.ts';
export { page } from './utils/page.ts';
export * as pool from './utils/pool.ts';
export * as signin from './utils/signin.ts';
export { FLOWS, loginChangedAt, SignIns } from './utils/signin.ts';
