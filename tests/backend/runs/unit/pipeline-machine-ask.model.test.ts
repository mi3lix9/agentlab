// The run machine, model-based, with a risky plan asked about and a merge asked about (tests/backend/support/runs).
import { pipelineModel } from '#tests/backend/support/runs/pipeline-model.ts';

pipelineModel({ plans: 'risky', merge: 'ask', rounds: 1 });
