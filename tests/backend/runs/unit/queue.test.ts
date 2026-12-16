import { expect, test } from 'bun:test';
import { docketReport } from '#backend/src/features/agent-link/index.ts';

test("a stage report job keeps every field the link's report carries", () => {
  const data = {
    kind: 'stage' as const,
    runId: 'r1',
    stage: 'stopped' as const,
    at: 1,
    detail: '',
    picked: 'the issue names src/api',
    resumable: 'approved' as const,
  };
  expect(docketReport.schema.parse(data)).toEqual(data);
});
