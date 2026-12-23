import { useCallback } from 'react';
import { errorText } from '@agentlab/core/text-rules';
import { usePost, usePostWord } from '@/shared/api/actions';
import { say, useAsk, type Question } from '@agentlab/ui';

/** Does something on the hub: asks first when `confirm` is given, then says what the hub said (or why it failed;
 * `refused` takes the reason instead, for a form that shows it by its fields). Resolves true when it was done.
 * `refusal`: the hub answers an empty word when it is done and its word when it will not (an answer, not a failure),
 * which is said (or given to `refused`) like a failure and resolves false. */
export function useAct() {
  const post = usePost();
  const postWord = usePostWord();
  const ask = useAsk();
  return useCallback(
    async (
      url: string,
      body: Record<string, unknown> = {},
      how: { confirm?: Question; quiet?: boolean; refusal?: boolean; refused?: (why: string) => void } = {},
    ) => {
      if (how.confirm && !(await ask(how.confirm))) return false;
      const refuse = (why: string) => {
        if (how.refused) how.refused(why);
        else say(why, { bad: true });
        return false;
      };
      try {
        if (how.refusal) {
          const word = await postWord(url, body);
          return word ? refuse(word) : true;
        }
        const said = await post(url, body);
        if (!how.quiet) say(said);
        return true;
      } catch (e) {
        return refuse(errorText(e));
      }
    },
    [post, postWord, ask],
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
