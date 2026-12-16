// A chat's pending request as a person reads it: its question and options, or what the approval is for.
import { text } from '@/core/utils/shapes.ts';
import { pyDumps } from '@agentlab/platform/utils/json';
import { oneLine } from '@agentlab/core/text-rules';
import { short, lastQuestion, plain } from '@/core/utils/text.ts';

export type Json = Record<string, unknown>;

// The turn item holding a question or approval request's questions and options, from its chat's requestItems.
export function requestItem(items: Json[], rqid: string): Json {
  return items.find((i) => i['requestId'] === rqid) ?? {};
}

// (headline, details) of a question: the headline stays short because iOS previews only ~250 characters.
export function describeQuestion(item: Json): [string, string] {
  const qs = (Array.isArray(item['questions']) ? item['questions'] : []) as Json[];
  if (!qs.length) return ['The agent is waiting for your answer.', ''];
  const head: string[] = [];
  qs.forEach((q, n) => {
    const header = q['header'];
    const tag = header !== undefined && header !== null && header !== '' && header !== 'Question' ? text(header) : '';
    const num = qs.length > 1 ? `${n + 1}/${qs.length} ` : '';
    head.push(`${num}${tag ? `${tag}: ` : ''}${lastQuestion(text(q['question']))}`);
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    const labels = options
      .map((o) => short(text(o['label']).replace(/\s*\(Recommended\)/g, ' (recommended)'), 40))
      .slice(0, 5);
    head.push(...labels.map((label, i) => `${i + 1}️⃣ ${label}`));
    if (labels.length && q['multiSelect']) head.push('(pick one or more)');
  });
  const lines: string[] = [];
  const context: string[] = [];
  for (const q of qs) {
    const options = (Array.isArray(q['options']) ? q['options'] : []) as Json[];
    options.forEach((o, i) => {
      const desc = text(o['description']);
      if (desc && desc !== o['label']) lines.push(`${String.fromCodePoint(9312 + i)} ${short(desc, 80)}`);
    });
    if (q['multiSelect']) lines.push('(pick one or more)');
    const asked = oneLine(text(q['question']));
    const question = lastQuestion(asked).replace(/…+$/, '');
    const rest = asked.includes(question) ? asked.replace(question, ' ').trim() : '';
    if (rest.length > 3) context.push(oneLine(rest));
  }
  if (context.length) lines.push(`ℹ︎ ${context.join(' ')}`);
  return [head.join('\n'), lines.join('\n')];
}

export function describeApproval(item: Json): [string, string] {
  let what = '';
  for (const k of ['title', 'reason', 'description', 'command', 'input']) {
    const v = item[k];
    if (typeof v === 'string' && v.trim()) {
      what = v;
      break;
    }
    if (typeof v === 'object' && v !== null && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
      what = pyDumps(v).slice(0, 400);
      break;
    }
  }
  return ['', plain(what) || 'The agent wants permission to continue.'];
}
