import * as stylex from '@stylexjs/stylex';
import { Button, caretPoint, Icon, Progress, Suggest } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, text, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type { Board as DocketBoard } from '@agentlab/core/docket';
import { errorText } from '@agentlab/core/text-rules';
import {
  insertMention,
  matchMentions,
  mentionables,
  mentionQuery,
  UPLOAD_ACCEPT,
  UPLOAD_MAX,
} from '@/features/docket/utils/docket';
import {
  code,
  continueList,
  endUpload,
  indent,
  isUrl,
  link,
  mentionAt,
  startUpload,
  toggleList,
  toggleQuote,
  uploadMark,
  wrap,
  type Edit,
} from '@/features/docket/utils/editing';
import { AgentMark, PersonMark } from '@agentlab/ui';
import { Markdown } from '@/shared/components/Markdown';
import { randomUuid } from '@/shared/utils/uuid';

// Markdown written in a plain text area, Linear's way, for an issue's description and its comments.

const styles = stylex.create({
  box: {
    position: 'relative',
    display: 'grid',
    minWidth: 0,
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.line, ':focus-within': colors.accent },
    backgroundColor: colors.panel,
    transitionProperty: 'border-color',
    transitionDuration: duration.quick,
  },
  bare: { borderWidth: 0, backgroundColor: 'transparent' },
  area: {
    display: 'block',
    width: '100%',
    minWidth: 0,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.sans,
    // 17 px on a phone, so iOS doesn't zoom into the field
    fontSize: { default: text.body, [media.desktop]: type.body },
    lineHeight: 1.5,
    resize: 'none',
    fieldSizing: 'content',
    outline: 'none',
    tabSize: 2,
    '::placeholder': { color: colors.faint },
  },
  short: { minHeight: { default: 64, [media.coarse]: 72 }, maxHeight: 320 },
  doc: { minHeight: 140, maxHeight: '60vh' },
  // in a sheet that scrolls: as tall as what is written
  sheet: { minHeight: 96, paddingInline: 0, paddingBlock: space.xs },
  // a phone's composer over the keyboard: one line that grows a little
  line: { minHeight: 40, maxHeight: 140, paddingBlock: space.sm },
  preview: { paddingBlock: space.md, paddingInline: space.lg, minHeight: 64, overflowWrap: 'anywhere' },
  empty: { color: colors.faint, fontFamily: font.sans, fontSize: type.body },
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingInline: space.sm,
    paddingBlockEnd: space.sm,
    minWidth: 0,
  },
  hint: { flexGrow: 1, minWidth: 0, fontFamily: font.sans, fontSize: type.footnote, color: colors.faint },
  // a file dragged over it
  dropping: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  files: { display: 'grid', gap: space.sm, paddingInline: space.lg, paddingBlockEnd: space.sm, minWidth: 0 },
  fileInSheet: { paddingInline: 0 },
  failed: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minWidth: 0,
    color: colors.bad,
    fontFamily: font.sans,
    fontSize: type.footnote,
  },
  failedText: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  picker: { display: 'none' },
});

type Size = 'short' | 'doc' | 'sheet' | 'line';

type Format = 'mention' | 'bullet' | 'task' | 'code' | 'quote' | 'link';
export interface EditorHandle {
  format: (kind: Format) => void;
  focus: () => void;
  /** Opens the file picker (an Editor given `upload`). */
  attach: () => void;
}

/** Puts a file somewhere and gives the Markdown that shows it; rejects with why it could not. */
export type Upload = (file: File, onProgress: (done: number) => void) => Promise<{ markdown: string }>;

interface Sending {
  id: string;
  name: string;
  done: number; // 0 to 1
  error: string;
}

/** The formatting keys over an Editor (its `handle.format`), for a keyboard toolbar. */
export const FORMAT_KEYS: readonly { value: Format; label: string; icon: string }[] = [
  { value: 'mention', label: 'Mention', icon: 'at' },
  { value: 'bullet', label: 'Bulleted list', icon: 'list' },
  { value: 'task', label: 'Checklist', icon: 'checklist' },
  { value: 'code', label: 'Code', icon: 'code' },
  { value: 'quote', label: 'Quote', icon: 'quote' },
  { value: 'link', label: 'Link', icon: 'link' },
];

/** Markdown written in a plain text area, Linear's way: Cmd+B bold, Cmd+I italic, Cmd+K a link, Cmd+Shift+7 or 8 a
 * numbered or bulleted list, Tab moves a list item in, Enter goes on with the list, a URL pasted over words links
 * them, and @ suggests the people, the companions and the agent. Cmd+Enter `onSubmit`s, Escape `onCancel`s; Preview
 * shows it rendered. `actions` sit at its foot (a Send button). Given `upload`, a file picked, pasted or dropped goes
 * up with its progress shown, its place held in the text until its Markdown takes it. */
export function Editor({
  d,
  value,
  onChange,
  label,
  placeholder,
  hint,
  size = 'short',
  bare,
  focusOnMount,
  onSubmit,
  onCancel,
  onBlur,
  onFocus,
  actions,
  handle,
  plain,
  upload,
}: {
  /** For keys outside it (a keyboard toolbar). */
  handle?: Ref<EditorHandle>;
  /** No foot: its keys are a toolbar's. */
  plain?: boolean;
  upload?: Upload;
  d: Pick<DocketBoard, 'board' | 'members' | 'companions' | 'me'>;
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  hint?: string;
  size?: Size;
  /** No frame of its own (inside a sheet that frames it). */
  bare?: boolean;
  /** Opened by a person to write in it (an edit, a reply), the caret at the end. */
  focusOnMount?: boolean;
  onSubmit?: () => unknown;
  onCancel?: () => unknown;
  onBlur?: () => unknown;
  /** Focus came into it from outside. */
  onFocus?: () => unknown;
  actions?: ReactNode;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [preview, setPreview] = useState(false);
  const [sending, setSending] = useState<Sending[]>([]);
  const [dropping, setDropping] = useState(false);
  // an upload ends after more is typed: it changes the text as it is then
  const latest = useRef(value);
  // whether its selection was ever set (it keeps its place while a button has the focus)
  const typedIn = useRef(false);
  useLayoutEffect(() => {
    latest.current = value;
  }, [value]);
  const [mention, setMention] = useState<{
    start: number;
    query: string;
    at: { top: number; left: number; above: boolean };
  } | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const pending = useRef<[number, number] | null>(null);
  const people = useMemo(() => mentionables(d), [d]);
  const found = useMemo(() => (mention ? matchMentions(people, mention.query) : []), [people, mention]);
  const highlighted = found.find((m) => `${m.kind}:${m.id}` === active) ?? found[0];

  const [focusing] = useState(focusOnMount);
  useEffect(() => {
    const el = area.current;
    if (!focusing || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focusing]);

  // a change made here puts the caret where it belongs once React has written the text
  useLayoutEffect(() => {
    const el = area.current;
    if (el && pending.current) {
      el.setSelectionRange(...pending.current);
      pending.current = null;
    }
  }, [value]);

  const look = (el: HTMLTextAreaElement, words = el.value) => {
    const caret = el.selectionStart;
    const q = el.selectionEnd === caret ? mentionQuery(words, caret) : null;
    if (!q) {
      setMention(null);
      return;
    }
    if (mention?.start === q.start) setMention({ ...mention, query: q.query });
    else {
      const at = caretPoint(el, q.start);
      setMention({ ...q, at: { ...at, top: at.top + el.offsetTop, left: at.left + el.offsetLeft } });
      setActive(null);
    }
  };
  const change = (next: string) => {
    latest.current = next;
    onChange(next);
  };
  const apply = (e: Edit) => {
    pending.current = [e.start, e.end];
    change(e.value);
  };
  const sent = (id: string, to: Partial<Sending> | null) => {
    setSending((list) => (to ? list.map((f) => (f.id === id ? { ...f, ...to } : f)) : list.filter((f) => f.id !== id)));
  };
  // each file's place goes in at the selection (the end, before any, or in Preview), one after another
  const send = (files: File[]) => {
    if (!upload || !files.length) return;
    const el = preview || !typedIn.current ? null : area.current;
    let at = el ? [el.selectionStart, el.selectionEnd] : [latest.current.length, latest.current.length];
    for (const file of files) {
      const id = randomUuid().slice(0, 8);
      const name = file.name || 'file';
      if (file.size > UPLOAD_MAX) {
        setSending((list) => [...list, { id, name, done: 0, error: 'A file is at most 10 MB.' }]);
        continue;
      }
      const mark = uploadMark(id, name);
      const placed = startUpload(latest.current, at[0] ?? 0, at[1] ?? 0, mark);
      at = [placed.start, placed.start];
      apply(placed);
      setSending((list) => [...list, { id, name, done: 0, error: '' }]);
      upload(file, (done) => {
        sent(id, { done });
      }).then(
        (made) => {
          change(endUpload(latest.current, mark, made.markdown));
          sent(id, null);
        },
        (e: unknown) => {
          change(endUpload(latest.current, mark, ''));
          sent(id, { error: errorText(e) });
        },
      );
    }
  };
  const format = (kind: Format) => {
    const el = area.current;
    if (!el) return;
    el.focus();
    const [s, t] = [el.selectionStart, el.selectionEnd];
    if (kind === 'mention') {
      apply(mentionAt(el.value, s, t));
      // the list opens once the @ is in the text and the caret after it
      requestAnimationFrame(() => {
        look(el);
      });
    } else if (kind === 'code') apply(code(el.value, s, t));
    else if (kind === 'quote') apply(toggleQuote(el.value, s, t));
    else if (kind === 'link') apply(link(el.value, s, t));
    else {
      const e = toggleList(el.value, s, t, kind);
      apply({ ...e, start: e.end });
    }
  };
  useImperativeHandle(handle, () => ({
    format,
    focus: () => {
      area.current?.focus();
    },
    attach: () => {
      picker.current?.click();
    },
  }));
  const pick = (key: string | undefined) => {
    const m = found.find((x) => `${x.kind}:${x.id}` === key);
    const el = area.current;
    if (!m || !mention || !el) return;
    const next = insertMention(value, mention.start, el.selectionStart, m.handle);
    setMention(null);
    apply({ value: next.text, start: next.caret, end: next.caret });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const [s, t] = [el.selectionStart, el.selectionEnd];
    const mod = e.metaKey || e.ctrlKey;
    if (mention && found.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const at = highlighted ? found.indexOf(highlighted) : -1;
        const next = found[(at + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length];
        setActive(next ? `${next.kind}:${next.id}` : null);
        return;
      }
      if ((e.key === 'Enter' && !mod) || e.key === 'Tab') {
        e.preventDefault();
        pick(highlighted && `${highlighted.kind}:${highlighted.id}`);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (mod && e.key === 'Enter' && onSubmit) {
      e.preventDefault();
      void onSubmit();
    } else if (e.key === 'Escape' && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      void onCancel();
    } else if (mod && !e.shiftKey && (e.key === 'b' || e.key === 'i')) {
      e.preventDefault();
      apply(wrap(el.value, s, t, e.key === 'b' ? '**' : '_'));
    } else if (mod && !e.shiftKey && e.key === 'k') {
      e.preventDefault();
      apply(link(el.value, s, t));
    } else if (mod && e.shiftKey && (e.code === 'Digit7' || e.code === 'Digit8' || e.code === 'Digit9')) {
      e.preventDefault();
      apply(toggleList(el.value, s, t, e.code === 'Digit8' ? 'bullet' : e.code === 'Digit9' ? 'task' : 'number'));
    } else if (e.key === 'Tab' && !mod) {
      const next = indent(el.value, s, t, e.shiftKey);
      if (next) {
        e.preventDefault();
        apply(next);
      }
    } else if (e.key === 'Enter' && !mod && !e.shiftKey && !e.nativeEvent.isComposing) {
      const next = continueList(el.value, s, t);
      if (next) {
        e.preventDefault();
        apply(next);
      }
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (upload && e.clipboardData.files.length) {
      e.preventDefault();
      typedIn.current = true;
      send([...e.clipboardData.files]);
      return;
    }
    const pasted = e.clipboardData.getData('text/plain');
    if (el.selectionStart !== el.selectionEnd && isUrl(pasted)) {
      e.preventDefault();
      apply(link(el.value, el.selectionStart, el.selectionEnd, pasted.trim()));
    }
  };
  const suggesting = !!mention && found.length > 0;

  return (
    <div
      {...stylex.props(styles.box, bare && styles.bare, dropping && styles.dropping)}
      // Preview and the actions are part of it: only leaving the whole editor counts as done
      onBlur={(e) => {
        if (onBlur && !e.currentTarget.contains(e.relatedTarget)) void onBlur();
      }}
      onFocus={(e) => {
        if (onFocus && !e.currentTarget.contains(e.relatedTarget)) void onFocus();
      }}
      onDragOver={(e) => {
        if (!upload || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!upload || !e.dataTransfer.files.length) return;
        e.preventDefault();
        setDropping(false);
        send([...e.dataTransfer.files]);
      }}
    >
      {preview ? (
        <div {...stylex.props(styles.preview, !value.trim() && styles.empty)}>
          {value.trim() ? <Markdown text={value} board={d.board.id} /> : 'Nothing to preview.'}
        </div>
      ) : (
        <textarea
          ref={area}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
          }}
          aria-label={label}
          placeholder={placeholder}
          spellCheck
          autoComplete="off"
          {...stylex.props(styles.area, styles[size])}
          onKeyDown={onKeyDown}
          onBlur={() => {
            setMention(null);
          }}
          onPaste={onPaste}
          onInput={(e) => {
            typedIn.current = true;
            look(e.currentTarget);
          }}
          onSelect={(e) => {
            typedIn.current = true;
            if (mention) look(e.currentTarget);
          }}
          role={suggesting ? 'combobox' : undefined}
          aria-expanded={suggesting ? true : undefined}
          aria-controls={suggesting ? listId : undefined}
          aria-autocomplete={suggesting ? 'list' : undefined}
          aria-activedescendant={mention && highlighted ? `${listId}-${highlighted.kind}:${highlighted.id}` : undefined}
        />
      )}
      {mention && suggesting && !preview && (
        <Suggest
          id={listId}
          label="Mention"
          at={mention.at}
          active={highlighted ? `${highlighted.kind}:${highlighted.id}` : null}
          items={found.map((m) => {
            const name = m.name.replace(/ \((you|your agent)\)$/, '');
            return {
              value: `${m.kind}:${m.id}`,
              label: m.name,
              hint: `@${m.handle}`,
              icon:
                m.kind === 'person' ? <PersonMark name={name} size="tiny" /> : <AgentMark name={name} size="tiny" />,
            };
          })}
          onActive={setActive}
          onPick={pick}
        />
      )}
      {sending.length > 0 && (
        <div {...stylex.props(styles.files, size === 'sheet' && styles.fileInSheet)}>
          {sending.map((f) =>
            f.error ? (
              <div key={f.id} role="alert" {...stylex.props(styles.failed)}>
                <Icon name="alert" />
                <span {...stylex.props(styles.failedText)}>{`Couldn’t attach ${f.name}: ${f.error}`}</span>
                <Button
                  variant="plain"
                  size="sm"
                  aria-label={`Dismiss the error about ${f.name}`}
                  onClick={() => {
                    sent(f.id, null);
                  }}
                >
                  <Icon name="close" />
                </Button>
              </div>
            ) : (
              <Progress key={f.id} value={Math.round(f.done * 100)} label={`Uploading ${f.name}`} />
            ),
          )}
        </div>
      )}
      {upload && (
        <input
          ref={picker}
          type="file"
          accept={UPLOAD_ACCEPT}
          multiple
          tabIndex={-1}
          aria-hidden
          {...stylex.props(styles.picker)}
          onChange={(e) => {
            send([...(e.currentTarget.files ?? [])]);
            e.currentTarget.value = '';
          }}
        />
      )}
      {!plain && (
        <div {...stylex.props(styles.foot)}>
          <span {...stylex.props(styles.hint)}>{hint}</span>
          {upload && !preview && (
            <Button
              variant="plain"
              size="sm"
              aria-label="Attach an image or a PDF"
              title="Attach an image or a PDF (or paste or drop one)"
              onClick={() => picker.current?.click()}
            >
              <Icon name="photo" />
            </Button>
          )}
          {!preview && (
            <Button
              variant="plain"
              size="sm"
              aria-label="Checklist"
              title="Checklist (⌘⇧9)"
              onClick={() => {
                const el = area.current;
                if (!el) return;
                apply(toggleList(el.value, el.selectionStart, el.selectionEnd, 'task'));
                el.focus();
              }}
            >
              <Icon name="checklist" />
            </Button>
          )}
          <Button
            variant="plain"
            size="sm"
            aria-label={preview ? 'Write' : 'Preview'}
            onClick={() => {
              setPreview((v) => !v);
            }}
          >
            <Icon name={preview ? 'edit' : 'eye'} />
          </Button>
          {actions}
        </div>
      )}
    </div>
  );
}

const prose = stylex.create({
  // a click on the words edits them; a link or a task box keeps its own click
  box: { minWidth: 0, overflowWrap: 'anywhere', cursor: 'text' },
  still: { cursor: 'auto' },
  add: {
    appearance: 'none',
    display: 'block',
    width: '100%',
    minHeight: 44,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.faint,
    fontFamily: font.sans,
    fontSize: type.body,
    textAlign: 'start',
    cursor: 'text',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
});

/** Written Markdown that turns into its Editor on a click (`onEdit`); a viewer's only reads. Empty, it offers `empty`. */
export function Prose({
  text: words,
  empty,
  board,
  onEdit,
  onToggleTask,
}: {
  text: string;
  empty: string;
  /** The Docket board it is on (its Linear uploads load through Docket). */
  board: string;
  onEdit?: () => void;
  onToggleTask?: (n: number) => unknown;
}) {
  if (!words.trim())
    return onEdit ? (
      <button type="button" {...stylex.props(prose.add)} onClick={onEdit}>
        {empty}
      </button>
    ) : null;
  if (!onEdit)
    return (
      <div {...stylex.props(prose.box, prose.still)}>
        <Markdown text={words} board={board} />
      </div>
    );
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      {...stylex.props(prose.box)}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('a, input, button')) onEdit();
      }}
    >
      <Markdown text={words} board={board} onToggleTask={onToggleTask} />
    </div>
  );
}
