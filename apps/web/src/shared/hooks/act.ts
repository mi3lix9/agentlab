import { useCallback } from 'react';
import { errorText } from '@agentlab/core/text-rules';
import { usePost } from '@/shared/api/actions';
import { say, sayError, useAsk, type Question } from '@agentlab/ui';

/** Does something on the hub: asks first when `confirm` is given, then says what the hub said (or why it failed;
 * `refused` takes the reason instead, for a form that shows it by its fields). Resolves true when it was done. */
export function useAct() {
  const post = usePost();
  const ask = useAsk();
  return useCallback(
    async (
      url: string,
      body: Record<string, unknown> = {},
      how: { confirm?: Question; quiet?: boolean; refused?: (why: string) => void } = {},
    ) => {
      if (how.confirm && !(await ask(how.confirm))) return false;
      try {
        const said = await post(url, body);
        if (!how.quiet) say(said);
        return true;
      } catch (e) {
        if (how.refused) how.refused(errorText(e));
        else sayError(e);
        return false;
      }
    },
    [post, ask],
  );
}

/** Puts `text` on the clipboard and says so; resolves whether it got there. */
export async function copyText(text: string, what = 'Copied'): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    say(what);
    return true;
  } catch {
    if (copyBySelection(text)) {
      say(what);
      return true;
    }
    say('Can’t copy here: select the text instead', { bad: true });
    return false;
  }
}

// Where the Clipboard API is refused (an embedded browser, a page without clipboard permission): the old select-and-copy.
function copyBySelection(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- the only copy that works where the Clipboard API is refused
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
