// The code index in each place a coding agent runs (the agent image, each agent's container, the host agent).
import { Layer } from 'effect';
import { CodeIndexProbeService } from './probe.service.ts';
import { CodeIndexService } from './service.ts';

// The code index services; need the core and the stacks.
export const CodeIndexLayer = CodeIndexService.layer.pipe(Layer.provideMerge(CodeIndexProbeService.layer));

export { CodeIndexProbeService, type CodeIndexProbe } from './probe.service.ts';
export { CodeIndexService, type CodeIndex, type SurveyOptions } from './service.ts';
export type { Place, Report, Seen, Verdict } from './utils/codeindex.ts';
export * as codeindex from './utils/codeindex.ts';
