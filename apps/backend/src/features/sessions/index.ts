// The sessions feature, the gate's: who a request is, by Access, the HTTPS sign-in or the view switch, and the answer
// the edge is given. Nothing is stored; the cookies are stateless.
import { Layer } from 'effect';
import { SessionsController } from './controller.ts';
import { SessionsService } from './service.ts';

export { REQUEST_TIMEOUT_MS, MAX_HEADER_BYTES, SessionsController } from './controller.ts';
export { SessionsAuditService, USE_WINDOW_MS, type SessionsAudit } from './audit.service.ts';
export { SessionsConfigService, type SessionsConfig } from './config.service.ts';
export { SessionsEdgeService, type SessionsEdge } from './edge.service.ts';
export { SignInError, TokenError } from './errors.ts';
export { SessionsNetbirdService, type SessionsNetbird } from './netbird.service.ts';
export { SessionsOidcService, type SessionsOidc } from './oidc.service.ts';
export type { Post } from '@/core/http.ts';
export { SessionsOnboardingClient, type SessionsOnboarding } from './onboarding.client.ts';
export { SessionsSecretsService, type SessionsSecrets } from './secrets.service.ts';
export { SessionsService } from './service.ts';
export { SessionsTokensService, type SessionsTokens } from './tokens.service.ts';
export { CALLBACK, PENDING, SESSION, SESSION_TTL } from './utils/oidc.ts';
export { LOCAL, VIEW } from './utils/types.ts';
export { hostOf, noneAllowed, portOf, Config } from './utils/config.ts';
export { safeNext } from './utils/request.ts';
export { parseRange } from './utils/address.ts';

// The gate's HTTP on top of its rules; the rules' parts (config, tokens, sign-in, onboarding, pairing) are provided.
export const SessionsLayer = SessionsController.layer.pipe(Layer.provideMerge(SessionsService.layer));
export type { OidcOptions } from './oidc.service.ts';
