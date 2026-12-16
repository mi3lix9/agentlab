// The id of a stopped run's resume job: one job each.
export const jobId = (run: string): string => `resume-${run.replaceAll(':', '_')}`;
