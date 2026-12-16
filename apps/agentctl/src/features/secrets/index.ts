// `agentctl secret`: the secrets this cluster uses and saving one from stdin.
import { Layer } from 'effect';
import { SecretsInputService } from './input.service.ts';
import { SecretsService } from './service.ts';

// The secrets services; needs the core.
export const SecretsLayer = SecretsService.layer.pipe(Layer.provideMerge(SecretsInputService.layer));

export { SecretsInputService, type SecretsInput } from './input.service.ts';
export { SecretsService, type Secrets } from './service.ts';
export { known, unknownMessage, type SecretRow } from './utils/secret.ts';
export * as secret from './utils/secret.ts';
