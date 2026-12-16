// What a review chat may not do, however it is told to: write to GitHub, push, or send a message. The rules read a Bash
// command or an MCP tool call and answer why it is refused, or '' when it passes. A review only reads; the companion
// posts what the review hands over.

// Words that start a write in `gh <group> <verb>` (reads, like view, list, diff, checks and status, are not here).
const GH_WRITES = new Set([
  'review',
  'merge',
  'comment',
  'edit',
  'close',
  'reopen',
  'create',
  'delete',
  'ready',
  'lock',
  'unlock',
  'update-branch',
  'transfer',
  'pin',
  'unpin',
  'rename',
  'archive',
  'unarchive',
  'fork',
  'sync',
  'set',
  'remove',
  'add',
  'run',
  'rerun',
  'cancel',
  'enable',
  'disable',
  'upload',
  'develop',
  'import',
]);

// Programs that run another program, whose own arguments come after theirs.
const WRAPPERS = new Set([
  'sudo',
  'env',
  'command',
  'exec',
  'nohup',
  'time',
  'nice',
  'timeout',
  'xargs',
  'stdbuf',
  'builtin',
]);
// Programs whose argument is a shell script of its own.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'eval']);

// Hosts a write over HTTP reaches GitHub or a chat service on.
const WRITE_HOSTS =
  /(?:github\.com|slack\.com|telegram\.org|discord(?:app)?\.com|whatsapp\.(?:com|net)|api\.twilio\.com)/i;

// A read-only MCP tool: it has a word like get, list, search or read in its name (get_file_contents, pull_request_read,
// slack_read_channel).
const READS = /(?:^|_)(?:get|list|search|read|fetch|find|view|lookup)(?:_|$)/;
// MCP servers that reach GitHub or a chat service: only their reads pass.
const MESSAGING = /github|slack|gmail|mail|telegram|whatsapp|discord|teams|sms|signal|messenger|channels/i;
// T3's own tools that write to GitHub.
const T3_GITHUB_WRITES = new Set([
  'pull_request_create',
  'pull_request_merge',
  'pull_request_respond',
  'pull_request_review',
  'pull_request_update',
  'comment_on_issue',
  'create_issue',
  'set_issue_state',
]);

const OPERATORS = new Set([';', '&', '|', '\n', '(', ')', '`']);
// Words that stand before a command without being one.
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);

// A shell line's simple commands, each as its words (quotes taken off). A subshell, a command substitution and a script given
// to `bash -c` or `eval` are read as commands of their own.
export function commandsOf(line: string, depth = 0): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let has = false;
  let quote = '';
  const endWord = (): void => {
    if (has) words.push(word);
    word = '';
    has = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? '';
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i] ?? '';
      else word += c;
      continue;
    }
    if (c === '\\' && i + 1 < line.length) {
      word += line[++i] ?? '';
      has = true;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === ' ' || c === '\t') endWord();
    else if (OPERATORS.has(c)) endCommand();
    else if (c === '#' && !has) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else {
      word += c;
      has = true;
    }
  }
  endCommand();
  if (depth > 3) return out;
  const inner: string[][] = [];
  for (const command of out) {
    const shell = command.some((w, i) => (SHELLS.has(base(w)) && i < 3) || w === 'eval');
    command.forEach((w, i) => {
      const before = command[i - 1] ?? '';
      const script = (shell && before.startsWith('-') && before.endsWith('c')) || w.includes('$(');
      if (script || w.includes('`') || (command[0] === 'eval' && i > 0)) inner.push(...commandsOf(w, depth + 1));
    });
  }
  return [...out, ...inner];
}

const base = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

// The program and its arguments, past `VAR=x` assignments and wrappers (sudo, env, timeout 5, xargs ...).
function programOf(command: readonly string[]): { program: string; args: string[] } {
  let i = 0;
  for (;;) {
    const word = command[i] ?? '';
    if (/^[A-Za-z_]\w*=/.test(word) || KEYWORDS.has(word)) i++;
    else if (WRAPPERS.has(base(word))) {
      i++;
      while ((command[i] ?? '').startsWith('-') || /^\d+[smhd]?$/.test(command[i] ?? '')) i++;
    } else return { program: base(word), args: command.slice(i + 1) };
  }
}

// The words of `args` that are not flags, past the flags that take a value (`names`, each as `-R x` or `--repo=x`).
function positionals(args: readonly string[], valued: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (valued.has(a)) i++;
    else if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

const GH_VALUED = new Set(['-R', '--repo', '--hostname']);

function gh(args: readonly string[]): string {
  const [group = '', verb = ''] = positionals(args, GH_VALUED);
  if (group === 'api') return ghApi(args);
  if (GH_WRITES.has(verb) && group !== 'auth' && group !== 'alias' && group !== 'config') return `gh ${group} ${verb}`;
  return '';
}

// `gh api` is a read only as a GET with no fields and no input (gh sends a POST for either).
function ghApi(args: readonly string[]): string {
  const sends = args.find((a) => /^(?:-[fF]|--field|--raw-field|--input)(?:$|[=\w])/.test(a) && a !== '--fields');
  if (sends) return `gh api ${sends}`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const method =
      a === '-X' || a === '--method'
        ? args[i + 1]
        : /^-X./.test(a)
          ? a.slice(2)
          : a.startsWith('--method=')
            ? a.slice(9)
            : undefined;
    if (method !== undefined && method.toUpperCase() !== 'GET') return `gh api -X ${method.toUpperCase()}`;
  }
  return '';
}

const GIT_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

function git(args: readonly string[]): string {
  return positionals(args, GIT_VALUED)[0] === 'push' ? 'git push' : '';
}

// curl and wget that send data to GitHub or a chat service (a POST to a local server under test is QA, and passes).
function http(program: string, args: readonly string[]): string {
  const sends = args.some((a, i) => {
    if (
      /^(?:-d|-F|-T|--data.*|--form.*|--json|--upload-file|--post-data|--post-file|--body-data|--body-file)(?:$|=)/.test(
        a,
      )
    )
      return true;
    if (/^-[dFT]./.test(a)) return true;
    const method =
      a === '-X' || a === '--request' || a === '--method'
        ? args[i + 1]
        : /^-X./.test(a)
          ? a.slice(2)
          : /^--(?:request|method)=/.test(a)
            ? a.slice(a.indexOf('=') + 1)
            : undefined;
    return method !== undefined && !/^(?:GET|HEAD)$/i.test(method);
  });
  return sends && args.some((a) => WRITE_HOSTS.test(a)) ? `${program} sending to a code host or chat service` : '';
}

// Why a Bash command is refused in a review chat, or ''.
export function refuseCommand(line: string): string {
  for (const command of commandsOf(line)) {
    const { program, args } = programOf(command);
    const why =
      program === 'gh'
        ? gh(args)
        : program === 'git'
          ? git(args)
          : program === 'curl' || program === 'wget'
            ? http(program, args)
            : '';
    if (why) return why;
  }
  return '';
}

// Why an MCP tool (mcp__<server>__<tool>) is refused in a review chat, or ''.
export function refuseTool(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return '';
  const [, server = '', tool = ''] = m;
  if (server === 't3-code') return T3_GITHUB_WRITES.has(tool) ? name : '';
  return MESSAGING.test(server) && !READS.test(tool) ? name : '';
}

export interface ToolCall {
  tool_name?: unknown;
  tool_input?: { command?: unknown } | null;
}

// Why the hook's JSON is refused in a review chat, or '' (also for input that is no JSON).
export function refusalOf(input: string): string {
  try {
    return refusal(JSON.parse(input) as ToolCall);
  } catch {
    return '';
  }
}

// Why a call is refused in a review chat, or '': what it would do, by its name and (for a shell) its command.
export function refusal(call: ToolCall): string {
  const name = typeof call.tool_name === 'string' ? call.tool_name : '';
  if (name.startsWith('mcp__')) return refuseTool(name);
  const command = call.tool_input?.command;
  return typeof command === 'string' ? refuseCommand(command) : '';
}
