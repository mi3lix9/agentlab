// A rejection or thrown error of one step, as the toolbox's tagged error.
import { errorText } from '@agentlab/platform/utils/text';
import { ToolboxFailed } from '@/features/toolbox/errors.ts';

export const failed = (step: string) => (error: unknown) => new ToolboxFailed({ step, why: errorText(error) });
