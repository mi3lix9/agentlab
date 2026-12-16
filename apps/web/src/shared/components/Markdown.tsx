import * as stylex from '@stylexjs/stylex';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { createContext, Fragment, useContext, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { shownFileUrl } from '@agentlab/core/docket-rules';
import { CODE, emojify, fromSlack, isDocketFile, taskIndexAt, tidy } from '@/shared/utils/markdown';

// Text as it was written to look: Markdown for what the hub and agents write, and Slack's own markup for what goes
// out to Slack, drawn the way Slack draws it with every word kept.

const styles = stylex.create({
  root: { display: 'grid', gap: space.md, minWidth: 0, overflowWrap: 'anywhere', lineHeight: 1.45 },
  p: { margin: 0 },
  // underlined: a link inside text is told apart by more than its colour
  a: { color: colors.accent, textDecoration: 'underline', textUnderlineOffset: 2 },
  strong: { fontWeight: 700 },
  code: {
    fontFamily: font.mono,
    fontSize: '0.88em',
    paddingInline: space.xs,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
  },
  pre: {
    margin: 0,
    padding: space.lg,
    borderRadius: radius.sm,
    backgroundColor: colors.idleSoft,
    overflowX: 'auto',
    whiteSpace: 'pre-wrap',
    fontFamily: font.mono,
    fontSize: type.footnote,
  },
  quote: {
    margin: 0,
    paddingInlineStart: space.lg,
    borderInlineStartWidth: 3,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.line2,
    color: colors.muted,
  },
  list: { margin: 0, paddingInlineStart: space.xxl, display: 'grid', gap: space.xs },
  tasks: { paddingInlineStart: space.xs, listStyle: 'none' },
  task: { display: 'block' },
  box: {
    width: 17,
    height: 17,
    margin: 0,
    marginInlineEnd: space.md,
    verticalAlign: '-3px',
    accentColor: colors.accent,
  },
  heading: { margin: 0, fontSize: type.headline, fontWeight: 700 },
  tableWrap: { overflowX: 'auto' },
  table: { borderCollapse: 'collapse', fontSize: type.footnote },
  cell: {
    paddingBlock: space.xs,
    paddingInline: space.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    textAlign: 'start',
  },
  hr: { width: '100%', borderWidth: 0, height: 1, backgroundColor: colors.line },
  // a file put on the board: as wide as the text at most, a tap opens it whole in a new tab
  imgLink: { display: 'inline-block', maxWidth: '100%', borderRadius: radius.sm, verticalAlign: 'top' },
  img: {
    display: 'block',
    maxWidth: '100%',
    maxHeight: 420,
    height: 'auto',
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.idleSoft,
    objectFit: 'contain',
  },
  // a comment's size: smaller text, tight paragraphs and lists, headings that barely rise over the words
  compactRoot: { gap: space.sm, fontSize: { default: 15, [media.desktop]: 14 }, lineHeight: 1.4 },
  listTight: { paddingInlineStart: space.xxl, gap: 2 },
  headingTight: { fontSize: '1.07em', fontWeight: 650, marginBlockStart: space.xs },
  preTight: { padding: space.md, fontSize: 12.5, lineHeight: 1.4 },
  // Slack's text keeps its line breaks and spaces as typed
  slack: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.45 },
  quoteLine: { display: 'block' },
  em: { fontStyle: 'italic' },
  strike: { textDecoration: 'line-through' },
});

// the text as shown and what ticks a box in it; null: the boxes only show
const TaskToggle = createContext<{ source: string; toggle: (n: number) => unknown } | null>(null);
const TaskIndex = createContext(-1);
// true inside a comment's compact text
const Compact = createContext(false);

function Heading({ children }: { children?: ReactNode }) {
  const tight = useContext(Compact);
  return <p {...stylex.props(styles.heading, tight && styles.headingTight)}>{children}</p>;
}

function Pre({ children }: { children?: ReactNode }) {
  const tight = useContext(Compact);
  return <pre {...stylex.props(styles.pre, tight && styles.preTight)}>{children}</pre>;
}

function List({ ordered, className, children }: { ordered?: boolean; className?: string; children?: ReactNode }) {
  const tight = useContext(Compact);
  const props = stylex.props(
    styles.list,
    tight && styles.listTight,
    className?.includes('contains-task-list') && styles.tasks,
  );
  return ordered ? <ol {...props}>{children}</ol> : <ul {...props}>{children}</ul>;
}

function TaskItem({ offset, children }: { offset: number; children: ReactNode }) {
  const tasks = useContext(TaskToggle);
  return (
    <li {...stylex.props(styles.task)}>
      <TaskIndex.Provider value={tasks ? taskIndexAt(tasks.source, offset) : -1}>{children}</TaskIndex.Provider>
    </li>
  );
}

function TaskBox({ checked }: { checked: boolean }) {
  const tasks = useContext(TaskToggle);
  const n = useContext(TaskIndex);
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={!tasks}
      aria-label={checked ? 'Done' : 'To do'}
      onChange={() => {
        void tasks?.toggle(n);
      }}
      {...stylex.props(styles.box)}
    />
  );
}

const components: Components = {
  p: ({ children }) => <p {...stylex.props(styles.p)}>{children}</p>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.a)}>
      {children}
    </a>
  ),
  strong: ({ children }) => <strong {...stylex.props(styles.strong)}>{children}</strong>,
  code: ({ children, className }) =>
    className ? <code>{children}</code> : <code {...stylex.props(styles.code)}>{children}</code>,
  pre: ({ children }) => <Pre>{children}</Pre>,
  blockquote: ({ children }) => <blockquote {...stylex.props(styles.quote)}>{children}</blockquote>,
  ul: ({ children, className }) => <List className={className}>{children}</List>,
  li: ({ children, className, node }) =>
    className?.includes('task-list-item') ? (
      <TaskItem offset={node?.position?.start.offset ?? 0}>{children}</TaskItem>
    ) : (
      <li>{children}</li>
    ),
  input: ({ checked, type: kind }) => (kind === 'checkbox' ? <TaskBox checked={!!checked} /> : null),
  ol: ({ children }) => <List ordered>{children}</List>,
  h1: ({ children }) => <Heading>{children}</Heading>,
  h2: ({ children }) => <Heading>{children}</Heading>,
  h3: ({ children }) => <Heading>{children}</Heading>,
  h4: ({ children }) => <Heading>{children}</Heading>,
  table: ({ children }) => (
    <div {...stylex.props(styles.tableWrap)}>
      <table {...stylex.props(styles.table)}>{children}</table>
    </div>
  ),
  th: ({ children }) => <th {...stylex.props(styles.cell)}>{children}</th>,
  td: ({ children }) => <td {...stylex.props(styles.cell)}>{children}</td>,
  hr: () => <hr {...stylex.props(styles.hr)} />,
  // Docket's own files show; no remote images in the hub: their alt text instead
  img: ({ src, alt }) =>
    typeof src === 'string' && isDocketFile(src) ? (
      <a href={src} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.imgLink)}>
        <img src={src} alt={alt ?? ''} loading="lazy" decoding="async" {...stylex.props(styles.img)} />
      </a>
    ) : (
      <span>{alt}</span>
    ),
};

// one line inside a sentence (an outcome, a status): its paragraph adds nothing around the words
const inlineComponents: Components = { ...components, p: ({ children }) => children };

/** Markdown (tables, lists, code, links, :emoji:), line breaks as written, never raw HTML. `slack`: written in
 * Slack's markup and read as Markdown first. `inline`: a line inside a sentence. `onToggleTask`: a task list's boxes
 * can be ticked, each by its place among the text's tasks. `board`: a Docket board's text, whose Linear uploads load
 * through Docket. */
export function Markdown({
  text,
  slack,
  inline,
  onToggleTask,
  board,
  compact,
}: {
  text: string;
  slack?: boolean;
  inline?: boolean;
  /** A comment's size: smaller text, tighter spacing. */
  compact?: boolean;
  onToggleTask?: (n: number) => unknown;
  board?: string;
}) {
  const shown = tidy(slack ? fromSlack(text) : text);
  const body = (
    <TaskToggle.Provider value={onToggleTask ? { source: shown, toggle: onToggleTask } : null}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={inline ? inlineComponents : components}
        urlTransform={board ? (url) => shownFileUrl(board, defaultUrlTransform(url)) : defaultUrlTransform}
      >
        {shown}
      </ReactMarkdown>
    </TaskToggle.Provider>
  );
  if (inline) return <span>{body}</span>;
  return (
    <Compact.Provider value={!!compact}>
      <div {...stylex.props(styles.root, compact && styles.compactRoot)}>{body}</div>
    </Compact.Provider>
  );
}

// Slack's markup (mrkdwn), as Slack draws it: *bold*, _italic_, ~strike~, `code`, ```blocks```, > quotes and
// <url|label> links. Everything else (a # heading, a - list, a | table) stays as typed, because Slack shows it so.
const SLACK_SPAN =
  /<(https?:\/\/[^|>\s]+|mailto:[^|>\s]+)(?:\|([^>]+))?>|<#[A-Z0-9]+\|([^>]+)>|<!(here|channel|everyone)>|(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])|(^|[^\w_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\w_])|(^|[^\w~])~(?!\s)([^~\n]+?)(?<!\s)~(?![\w~])/;

const unescape = (s: string) => emojify(s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));

/** A run of Slack text without code: links, mentions and *bold* _italic_ ~strike~ (nested one level). */
function slackSpans(text: string, depth = 0): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest) {
    const m = depth < 2 ? SLACK_SPAN.exec(rest) : null;
    if (!m) {
      out.push(unescape(rest));
      break;
    }
    if (m.index) out.push(unescape(rest.slice(0, m.index)));
    const [whole, url, label, channel, everyone, b0, bold, i0, italic, s0, strike] = m;
    if (url)
      out.push(
        <a key={key++} href={url} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.a)}>
          {unescape(label ?? url.replace(/^mailto:/, ''))}
        </a>,
      );
    else if (channel) out.push(`#${channel}`);
    else if (everyone) out.push(`@${everyone}`);
    else if (bold !== undefined)
      out.push(
        b0,
        <strong key={key++} {...stylex.props(styles.strong)}>
          {slackSpans(bold, depth + 1)}
        </strong>,
      );
    else if (italic !== undefined)
      out.push(
        i0,
        <em key={key++} {...stylex.props(styles.em)}>
          {slackSpans(italic, depth + 1)}
        </em>,
      );
    else if (strike !== undefined)
      out.push(
        s0,
        <s key={key++} {...stylex.props(styles.strike)}>
          {slackSpans(strike, depth + 1)}
        </s>,
      );
    rest = rest.slice(m.index + whole.length);
  }
  return out;
}

/** One line of Slack text: a quote when it starts with "> ". */
function slackLines(text: string): ReactNode[] {
  return text.split('\n').map((line, i, all) => {
    const quote = /^>\s?/.exec(line);
    const end = i < all.length - 1 ? '\n' : '';
    return quote ? (
      <span key={i} {...stylex.props(styles.quote, styles.quoteLine)}>
        {slackSpans(line.slice(quote[0].length))}
      </span>
    ) : (
      <Fragment key={i}>
        {slackSpans(line)}
        {end}
      </Fragment>
    );
  });
}

/** Text in Slack's markup, drawn as Slack draws it, every word as written. */
export function SlackText({ text }: { text: string }) {
  return (
    <div {...stylex.props(styles.slack)}>
      {text.split(CODE).map((part, i) =>
        i % 2 === 0 ? (
          <Fragment key={i}>{slackLines(part)}</Fragment>
        ) : part.startsWith('```') ? (
          <pre key={i} {...stylex.props(styles.pre)}>
            {part.slice(3, -3).replace(/^\n/, '')}
          </pre>
        ) : (
          <code key={i} {...stylex.props(styles.code)}>
            {part.slice(1, -1)}
          </code>
        ),
      )}
    </div>
  );
}
