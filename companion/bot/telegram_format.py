"""Text helpers for the Telegram transport, with no network or state: emoji shortcodes, rich Markdown, the HTML fallback
(Bot API `parse_mode=HTML`) and splitting long text."""

import html
import re

# Slack-style shortcodes the shared code writes -> Unicode. Anything not listed is dropped.
EMOJI = {
    'warning': '⚠️',
    'white_check_mark': '✅',
    'heavy_check_mark': '✔️',
    'x': '❌',
    'black_square_for_stop': '⏹️',
    'bar_chart': '📊',
    'seedling': '🌱',
    'no_entry_sign': '🚫',
    'no_entry': '⛔',
    'mag': '🔍',
    'hourglass_flowing_sand': '⏳',
    'hourglass': '⌛',
    'raised_hand': '✋',
    'outbox_tray': '📤',
    'inbox_tray': '📥',
    'pencil2': '✏️',
    'eyes': '👀',
    'double_vertical_bar': '⏸️',
    'trophy': '🏆',
    'octagonal_sign': '🛑',
    'link': '🔗',
    'jigsaw': '🧩',
    'checkered_flag': '🏁',
    'wastebasket': '🗑️',
    'question': '❓',
    'grey_question': '❔',
    'point_up': '☝️',
    'package': '📦',
    'newspaper': '📰',
    'key': '🔑',
    'handshake': '🤝',
    'bulb': '💡',
    'ballot_box_with_ballot': '🗳️',
    'arrows_counterclockwise': '🔄',
    'rocket': '🚀',
    'tada': '🎉',
    'fire': '🔥',
    'thumbsup': '👍',
    '+1': '👍',
    'thumbsdown': '👎',
    '-1': '👎',
    'pray': '🙏',
    'bug': '🐛',
    'memo': '📝',
    'clipboard': '📋',
    'lock': '🔒',
    'busts_in_silhouette': '👥',
    'unlock': '🔓',
    'speech_balloon': '💬',
    'camera': '📷',
    'tv': '📺',
    'bell': '🔔',
    'zap': '⚡',
    'robot_face': '🤖',
    'thinking_face': '🤔',
    'wave': '👋',
    'heart': '❤️',
    'hammer_and_wrench': '🛠️',
    'wrench': '🔧',
    'sparkles': '✨',
    'star': '⭐',
    'calendar': '📅',
    'clock3': '🕒',
    'books': '📚',
    'paperclip': '📎',
    'leftwards_arrow_with_hook': '↩️',
}

_SHORTCODE = re.compile(r'(?<![\w:]):([a-z+\-][a-z_0-9+-]*):(?![\w:])( ?)')
_CODE = re.compile(r'(```.*?```|`[^`\n]*`)', re.S)


def emoji(text: str | None) -> str:
    """':white_check_mark: Done' -> '✅ Done'; unknown shortcodes are dropped. Code spans are left alone."""
    parts = _CODE.split(text or '')
    for i in range(0, len(parts), 2):
        parts[i] = _SHORTCODE.sub(lambda m: (EMOJI[m.group(1)] + m.group(2)) if m.group(1) in EMOJI else '', parts[i])
    return ''.join(parts)


def escape_md(text: str | None) -> str:
    """Plain text -> rich Markdown that shows it verbatim (`<`, `&` and `>` are left for safe_md, which runs on all of
    it and turns them into entities: a backslash before `>` would show up next to the entity)."""
    return re.sub(r'([\\`*_\[\]~|$#])', r'\\\1', text or '')


_FENCE = re.compile(r' {0,3}(`{3,}|~{3,})(.*)$')


def _close_fence(line: str, fence: str) -> bool:
    m = re.fullmatch(r' {0,3}(`{3,}|~{3,})[ \t]*', line)
    return m is not None and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence)


def _inline_safe(line: str) -> str:
    """One Markdown line with `<`, `&` (and a `>` that is not a quote marker) turned into entities, code spans kept."""
    out, i, n, lead = [], 0, len(line), True
    while i < n:
        c = line[i]
        if c == '\\' and i + 1 < n:
            nxt = line[i + 1]
            out.append({'<': '&lt;', '&': '&amp;'}.get(nxt) or c + nxt)  # `\<` shows `<` either way
            i += 2
            lead = lead and nxt.isspace()
            continue
        if c == '`':
            j = i
            while j < n and line[j] == '`':
                j += 1
            run, k = line[i:j], j
            end = -1
            while k < n:  # the next run of exactly as many backticks closes the span
                if line[k] == '`':
                    e = k
                    while e < n and line[e] == '`':
                        e += 1
                    if e - k == j - i:
                        end = e
                        break
                    k = e
                else:
                    k += 1
            out.append(line[i:end] if end > 0 else run)
            i = end if end > 0 else j
            lead = False
            continue
        if c == '<':
            out.append('&lt;')
        elif c == '&':
            out.append('&amp;')
        elif c == '>' and not lead:
            out.append('&gt;')
        else:
            out.append(c)
        if lead and c not in ' \t>':
            lead = False
        i += 1
    return ''.join(out)


def safe_md(md: str | None) -> str:
    """Untrusted text -> rich Markdown that cannot carry HTML. Telegram's rich Markdown "can contain arbitrary HTML"
    (<tg-button>, <a>, <img>...), so every `<` and `&` outside code spans and closed code fences (literal, as in GitHub
    Markdown) becomes an entity, and so does a `>` that is not a quote marker. Fences stay as they are; their info
    string is cut to a language name."""
    lines, out, fence = (md or '').split('\n'), [], None
    for idx, line in enumerate(lines):
        if fence:
            out.append(line)
            if _close_fence(line, fence):
                fence = None
            continue
        m = _FENCE.match(line)
        if m and not (m.group(1)[0] == '`' and '`' in m.group(2)):
            ahead = lines[idx + 1 :]
            if any(_close_fence(x, m.group(1)) for x in ahead):
                fence = m.group(1)
                out.append(line[: m.start(2)] + re.sub(r'[^\w+#.-]', '', m.group(2)))
                continue
        out.append(_inline_safe(line))
    return '\n'.join(out)


def split(text: str, limit: int) -> list[str]:
    """Cut text into pieces of at most `limit` characters at line breaks, closing and reopening code fences."""
    if len(text) <= limit:
        return [text]
    room = limit - 8  # for a closing fence
    lines = []
    for raw in text.split('\n'):
        line = raw
        while len(line) > room:
            lines.append(line[:room])
            line = line[room:]
        lines.append(line)
    chunks: list[str] = []
    cur: list[str] = []
    size = 0
    fence: str | None = None
    for line in lines:
        if cur and size + len(line) + 1 > room:
            chunks.append('\n'.join(cur) + ('\n```' if fence else ''))
            cur = [fence] if fence else []
            size = len(fence) + 1 if fence else 0
        cur.append(line)
        size += len(line) + 1
        if line.lstrip().startswith('```'):
            fence = None if fence else line.strip()
    if cur:
        chunks.append('\n'.join(cur))
    return [c.strip('\n') for c in chunks if c.strip()]


def truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 40].rsplit('\n', 1)[0] + '\n\n…'


# --- HTML ---------------------------------------------------------------------------------------------------------


def inline_html(s: str | None) -> str:
    """Inline Markdown (links, bold, italic, strike) -> Telegram HTML; everything else is escaped."""
    s = html.escape(s or '', quote=False)
    stash = []

    def link(m: re.Match[str]) -> str:
        stash.append(f'<a href="{m.group(2).replace(chr(34), "%22")}">{m.group(1)}</a>')
        return f'\x00{len(stash) - 1}\x00'

    s = re.sub(r'\[([^\]\n]+)\]\(([^)\s]+)\)', link, s)
    s = re.sub(r'\*\*(.+?)\*\*|__(.+?)__', lambda m: f'<b>{m.group(1) or m.group(2)}</b>', s)
    s = re.sub(r'~~(.+?)~~', r'<s>\1</s>', s)
    s = re.sub(r'(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])', r'<i>\1</i>', s)
    s = re.sub(r'(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])', r'<i>\1</i>', s)
    return re.sub(r'\x00(\d+)\x00', lambda m: stash[int(m.group(1))], s)


def _blocks(text: str) -> str:
    out: list[str] = []
    quote: list[str] = []

    def flush() -> None:
        if quote:
            out.append('<blockquote>' + '\n'.join(inline_html(q) for q in quote) + '</blockquote>')
            quote.clear()

    for line in text.split('\n'):
        q = re.match(r'\s*>\s?(.*)$', line)
        if q:
            quote.append(q.group(1))
            continue
        flush()
        h = re.match(r'#{1,6}\s+(.+)$', line)
        if h:
            out.append(f'<b>{inline_html(h.group(1))}</b>')
            continue
        b = re.match(r'(\s*)[-*+]\s+(.*)$', line)
        out.append(f'{b.group(1)}• {inline_html(b.group(2))}' if b else inline_html(line))
    flush()
    return '\n'.join(out)


def to_html(md: str | None) -> str:
    """Markdown -> the HTML subset sendMessage/editMessageText accept (parse_mode=HTML)."""
    out = []
    for i, part in enumerate(_CODE.split(md or '')):
        if i % 2 == 0:
            out.append(_blocks(part))
        elif part.startswith('```'):
            body = re.sub(r'^[\w+-]*\n', '', part[3:-3])
            out.append(f'<pre>{html.escape(body.strip(chr(10)), quote=False)}</pre>')
        else:
            out.append(f'<code>{html.escape(part[1:-1], quote=False)}</code>')
    return ''.join(out)


def footer(note: str) -> str:
    """The grey line of a rich message."""
    return f'<footer>{inline_html(emoji(note))}</footer>'
