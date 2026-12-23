// The run machine, model-based, with every plan asked about and a low-risk merge done alone (tests/backend/support/runs).
import { pipelineModel } from '#tests/backend/support/runs/pipeline-model.ts';

pipelineModel({ plans: 'always', merge: 'low_risk', rounds: 2 });
