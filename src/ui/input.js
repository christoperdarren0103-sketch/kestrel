import { charWidth, displayWidth, truncate, truncateAnsi } from '../util/text.js';
import { buildMenuPanel, keyHint } from './widgets.js';

// ---------------------------------------------------------------------------
// Prompt editor: cursor-aware text state with history and word shortcuts.
// ---------------------------------------------------------------------------

const MAX_INPUT_LENGTH = 100000;
const TRAILING_PUNCT = '.,;:!?)]}';

// Tabs are shown as two spaces and pasted text is normalized to Unix newlines,
// so display widths and cursor positions always agree.
export function normalizeInputText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function prevIndex(text, i) {
  if (i <= 0) return 0;
  let n = i - 1;
  const code = text.charCodeAt(n);
  if (code >= 0xdc00 && code <= 0xdfff && n > 0) {
    const hi = text.charCodeAt(n - 1);
    if (hi >= 0xd800 && hi <= 0xdbff) n -= 1;
  }
  return n;
}

function nextIndex(text, i) {
  if (i >= text.length) return text.length;
  const code = text.charCodeAt(i);
  if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
    const lo = text.charCodeAt(i + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return i + 2;
  }
  return i + 1;
}

function isWordChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch);
}

function snapCursor(text, cursor) {
  let c = Math.max(0, Math.min(Number.isFinite(cursor) ? cursor : text.length, text.length));
  if (c > 0 && c < text.length) {
    const code = text.charCodeAt(c);
    if (code >= 0xdc00 && code <= 0xdfff) {
      const hi = text.charCodeAt(c - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) c -= 1;
    }
  }
  return c;
}

export class PromptEditor {
  constructor({ text = '', history = [] } = {}) {
    const norm = normalizeInputText(text);
    this.text = norm;
    this.cursor = norm.length;
    this.history = [];
    this.setHistory(history);
  }

  get value() {
    return this.text;
  }

  setHistory(history) {
    this.history = (Array.isArray(history) ? history : []).filter((x) => typeof x === 'string');
    this.histIndex = this.history.length;
    this.draft = '';
  }

  addHistory(entry) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      if (this.history[this.history.length - 1] !== entry) this.history.push(entry);
    }
    this.draft = '';
    this.histIndex = this.history.length;
  }

  setValue(text, cursor = null) {
    const norm = normalizeInputText(text);
    this.text = norm.slice(0, MAX_INPUT_LENGTH);
    this.cursor = snapCursor(this.text, cursor === null ? this.text.length : cursor);
    this.histIndex = this.history.length;
    this.draft = this.text;
  }

  reset() {
    this.text = '';
    this.cursor = 0;
    this.histIndex = this.history.length;
    this.draft = '';
  }

  _edited() {
    this.histIndex = this.history.length;
    this.draft = this.text;
  }

  _setFromHistory(text) {
    this.text = text;
    this.cursor = text.length;
  }

  insert(raw) {
    const str = normalizeInputText(raw);
    if (!str) return;
    if (this.text.length + str.length > MAX_INPUT_LENGTH) return;
    this.text = this.text.slice(0, this.cursor) + str + this.text.slice(this.cursor);
    this.cursor += str.length;
    this._edited();
  }

  backspace() {
    if (this.cursor === 0) return;
    const prev = prevIndex(this.text, this.cursor);
    this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
    this.cursor = prev;
    this._edited();
  }

  deleteForward() {
    if (this.cursor >= this.text.length) return;
    const next = nextIndex(this.text, this.cursor);
    this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
    this._edited();
  }

  deleteWordBefore() {
    if (this.cursor === 0) return;
    let start = this.cursor;
    while (start > 0 && /\s/.test(this.text[start - 1])) start -= 1;
    while (start > 0 && isWordChar(this.text[start - 1])) start -= 1;
    if (start === this.cursor) start = prevIndex(this.text, this.cursor);
    this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
    this.cursor = start;
    this._edited();
  }

  moveLeft() {
    this.cursor = prevIndex(this.text, this.cursor);
  }

  moveRight() {
    this.cursor = nextIndex(this.text, this.cursor);
  }

  moveWordLeft() {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.text[i - 1])) i -= 1;
    while (i > 0 && !/\s/.test(this.text[i - 1])) i -= 1;
    this.cursor = i;
  }

  moveWordRight() {
    let i = this.cursor;
    const n = this.text.length;
    while (i < n && /\s/.test(this.text[i])) i += 1;
    while (i < n && !/\s/.test(this.text[i])) i += 1;
    this.cursor = i;
  }

  home() {
    const idx = this.text.lastIndexOf('\n', this.cursor - 1);
    this.cursor = idx === -1 ? 0 : idx + 1;
  }

  end() {
    const idx = this.text.indexOf('\n', this.cursor);
    this.cursor = idx === -1 ? this.text.length : idx;
  }

  killToLineEnd() {
    const idx = this.text.indexOf('\n', this.cursor);
    const end = idx === -1 ? this.text.length : idx;
    if (end > this.cursor) this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
    else if (this.cursor < this.text.length) this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
    this._edited();
  }

  killToLineStart() {
    const idx = this.text.lastIndexOf('\n', this.cursor - 1);
    const start = idx === -1 ? 0 : idx + 1;
    if (start < this.cursor) this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
    this.cursor = start;
    this._edited();
  }

  historyUp() {
    if (this.history.length === 0) return false;
    if (this.histIndex === this.history.length) {
      this.draft = this.text;
      if (this.histIndex === 0) return false;
      this.histIndex -= 1;
    } else if (this.histIndex > 0) {
      this.histIndex -= 1;
    } else {
      return false;
    }
    this._setFromHistory(this.history[this.histIndex]);
    return true;
  }

  historyDown() {
    if (this.histIndex >= this.history.length) return false;
    this.histIndex += 1;
    this._setFromHistory(this.histIndex === this.history.length ? this.draft : this.history[this.histIndex]);
    return true;
  }

  // Apply a key event that edits text or moves the cursor. Returns true when
  // the key was consumed. Menu navigation (up/down/tab/enter/escape) is handled
  // by the caller.
  applyKey(key) {
    if (!key) return false;
    switch (key.name) {
      case 'text':
      case 'paste':
        this.insert(key.text || '');
        return true;
      case 'newline':
        this.insert('\n');
        return true;
      case 'backspace':
        this.backspace();
        return true;
      case 'delete':
        this.deleteForward();
        return true;
      case 'word-backspace':
        this.deleteWordBefore();
        return true;
      case 'left':
        this.moveLeft();
        return true;
      case 'right':
        this.moveRight();
        return true;
      case 'word-left':
        this.moveWordLeft();
        return true;
      case 'word-right':
        this.moveWordRight();
        return true;
      case 'home':
        this.home();
        return true;
      case 'end':
        this.end();
        return true;
      case 'ctrl':
        switch (key.key) {
          case 'a':
            this.home();
            return true;
          case 'e':
            this.end();
            return true;
          case 'b':
            this.moveLeft();
            return true;
          case 'f':
            this.moveRight();
            return true;
          case 'k':
            this.killToLineEnd();
            return true;
          case 'u':
            this.killToLineStart();
            return true;
          case 'w':
            this.deleteWordBefore();
            return true;
          case 'p':
            this.historyUp();
            return true;
          case 'n':
            this.historyDown();
            return true;
          default:
            return false;
        }
      default:
        return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Input layout (soft wrapping + cursor mapping)
// ---------------------------------------------------------------------------

// Wrap prompt text into visual rows of at most `width` cells. Cursor positions
// remain indices into the original text (newlines are kept in the text but not
// in row.text).
export function wrapInputRows(text, width) {
  const max = Math.max(1, width);
  const rows = [];
  let rowStart = 0;
  let buf = '';
  let col = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    if (ch === '\n') {
      rows.push({ start: rowStart, end: i, text: buf });
      i += 1;
      rowStart = i;
      buf = '';
      col = 0;
      continue;
    }
    const w = charWidth(cp);
    if (buf !== '' && w > 0 && col + w > max) {
      rows.push({ start: rowStart, end: i, text: buf });
      rowStart = i;
      buf = '';
      col = 0;
    }
    buf += ch;
    col += w;
    i += ch.length;
  }
  rows.push({ start: rowStart, end: text.length, text: buf });
  return rows;
}

// Map a cursor index to its visual row and column.
export function layoutInput(text, cursor, width) {
  const rows = wrapInputRows(text, width);
  const c = snapCursor(text, cursor);
  let cursorRow = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (c >= row.start && c <= row.end) {
      // Prefer the later row when the cursor sits exactly on a soft-wrap
      // boundary, so typing continues on the next visual line.
      const next = rows[r + 1];
      if (next && c === row.end && next.start === row.end && row.start !== row.end) continue;
      cursorRow = r;
      break;
    }
  }
  const row = rows[cursorRow];
  const cursorCol = displayWidth(text.slice(row.start, Math.max(row.start, Math.min(c, row.end))));
  return { rows, cursorRow, cursorCol };
}

// Move the cursor up or down one visual row, preserving the column where
// possible. Returns the new cursor index.
export function moveCursorVertical(text, cursor, width, dir) {
  const layout = layoutInput(text, cursor, width);
  const targetRow = Math.max(0, Math.min(layout.rows.length - 1, layout.cursorRow + dir));
  if (targetRow === layout.cursorRow) return cursor;
  const row = layout.rows[targetRow];
  let idx = row.start;
  let col = 0;
  for (const ch of row.text) {
    const w = charWidth(ch.codePointAt(0));
    if (col + w > layout.cursorCol) break;
    col += w;
    idx += ch.length;
  }
  return idx;
}

// ---------------------------------------------------------------------------
// Completion context detection (@ files, / commands)
// ---------------------------------------------------------------------------

// Return { type: 'slash'|'mention', query, start, end, quoted? } describing the
// completion menu that should be open for the current text + cursor, or null.
export function detectCompletion(text, cursor) {
  const c = snapCursor(text, cursor);
  // Slash menu: the whole prompt is a single command token ending at the cursor.
  if (
    text[0] === '/' &&
    c === text.length &&
    !/[\s]/.test(text) &&
    text.length >= 1
  ) {
    return { type: 'slash', query: text.slice(1), start: 0, end: text.length };
  }

  const before = text.slice(0, c);

  // 1. Open quoted mention: find the last @" before the cursor and make sure
  // it is token-aligned and not already closed. The query may contain spaces,
  // so it cannot be found with a whitespace scan.
  const qStart = before.lastIndexOf('@"');
  if (qStart !== -1 && (qStart === 0 || /\s/.test(before[qStart - 1]))) {
    const query = before.slice(qStart + 2);
    if (!query.includes('"')) {
      const close = text.indexOf('"', c);
      const lineEnd = text.indexOf('\n', c);
      let end = c;
      if (close !== -1 && (lineEnd === -1 || close < lineEnd)) end = close + 1;
      return { type: 'mention', quoted: true, query, start: qStart, end };
    }
  }

  // A completed quoted directory (@"some dir/") stays open for child
  // completion while the cursor is at the end of the prompt.
  if (c === text.length) {
    const closed = /(?:^|\s)@"([^"\n]*\/)"$/.exec(before);
    if (closed) {
      return {
        type: 'mention',
        quoted: true,
        query: closed[1],
        start: closed.index + (closed[0].startsWith('@') ? 0 : 1),
        end: c,
      };
    }
  }

  // Left boundary of the whitespace-delimited token containing the cursor.
  let wsLeft = c;
  while (wsLeft > 0 && !/\s/.test(before[wsLeft - 1])) wsLeft -= 1;
  const tokenBefore = before.slice(wsLeft);

  // 2. Unquoted mention: token starts with '@' and the cursor is after it.
  if (!tokenBefore.startsWith('@') || tokenBefore.length < 1) return null;
  if (c === wsLeft) return null;
  // Scan right to the end of the token, keeping trailing punctuation intact.
  let end = c;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  while (end > c && TRAILING_PUNCT.includes(text[end - 1])) end -= 1;
  const query = text.slice(wsLeft + 1, c);
  return { type: 'mention', quoted: false, query, start: wsLeft, end };
}

// Replace [start, end) with replacement text and return the new text + cursor.
export function applyCompletion(text, context, replacement) {
  const start = Math.max(0, Math.min(context.start, text.length));
  const end = Math.max(start, Math.min(context.end, text.length));
  const next = text.slice(0, start) + replacement + text.slice(end);
  return { text: next, cursor: start + replacement.length };
}

// ---------------------------------------------------------------------------
// Prompt block rendering
// ---------------------------------------------------------------------------

const PLACEHOLDER = 'Ask Kestrel to build, fix, or explain…';
const MARGIN = 2;
const MAX_BOX_WIDTH = 110;

function buildPopupLines(painter, cols, height, popup) {
  if (!popup || !Array.isArray(popup.rows) || popup.rows.length === 0) return [];
  // A popup needs at least one row plus top/bottom borders; below that, skip it.
  if (height < 7) return [];
  const budget = height - 4; // leave room for 1 input row, 2 borders and 1 hint
  const showHints = budget >= 4;
  const maxRows = Math.max(1, Math.min(popup.maxRows || 8, budget - (showHints ? 3 : 2)));
  const hintPairs =
    popup.hintPairs ||
    (popup.type === 'slash'
      ? [
          ['↑↓', 'move'],
          ['tab', 'complete'],
          ['enter', 'run'],
          ['esc', 'close'],
        ]
      : [
          ['↑↓', 'move'],
          ['enter', 'insert'],
          ['esc', 'close'],
        ]);
  const panelCols = Math.max(12, Math.min(cols - MARGIN * 2, 84));
  const panel = buildMenuPanel({
    painter,
    cols: panelCols,
    title: popup.title || '',
    rows: popup.rows,
    selectedIndex: popup.selectedIndex || 0,
    hintPairs: showHints ? hintPairs : null,
    maxRows,
    hintPrefix: popup.hintPrefix || null,
  });
  return panel.lines.map((line) => ' '.repeat(MARGIN) + line);
}

// Build the entire interactive prompt block: optional completion menu, boxed
// input, and a hint row. Returns { lines, cursor: { row, col }, width }.
export function buildPromptBlock({
  painter,
  cols,
  height,
  text = '',
  cursor = null,
  popup = null,
  planMode = false,
  autoApprove = false,
  flash = null,
}) {
  const p = painter;
  const w = Math.max(12, Number(cols) || 80);
  const h = Math.max(6, Number(height) || 24);
  const margin = MARGIN;
  const boxWidth = Math.max(10, Math.min(w - margin * 2, MAX_BOX_WIDTH));
  const contentWidth = Math.max(1, boxWidth - 6);
  const cur = cursor === null ? text.length : snapCursor(text, cursor);

  const popupLines = buildPopupLines(p, w, h, popup);
  const maxInputRows = Math.max(1, Math.min(7, h - 3 - popupLines.length));
  const layout = layoutInput(text, cur, contentWidth);
  const totalRows = layout.rows.length;
  const maxScroll = Math.max(0, totalRows - maxInputRows);
  const scrollTop = Math.max(0, Math.min(Math.max(0, layout.cursorRow - maxInputRows + 1), maxScroll));

  const border = (s) => p.fg('border', s);
  const lines = [...popupLines];
  lines.push(' '.repeat(margin) + border('╭' + '─'.repeat(boxWidth - 2) + '╮'));

  const isEmpty = text.length === 0;
  const placeholder = truncate(PLACEHOLDER, contentWidth);
  const visibleRows = layout.rows.slice(scrollTop, scrollTop + maxInputRows);
  for (let i = 0; i < visibleRows.length; i++) {
    const absRow = scrollTop + i;
    const row = visibleRows[i];
    let styled;
    let shownWidth;
    if (isEmpty) {
      styled = p.fg('dim', placeholder);
      shownWidth = displayWidth(placeholder);
    } else {
      styled = p.fg('bright', row.text);
      shownWidth = displayWidth(row.text);
    }
    const pad = ' '.repeat(Math.max(0, contentWidth - shownWidth));
    const glyph = absRow === 0 ? p.fg('accent', '❯', { bold: true }) : ' ';
    lines.push(
      ' '.repeat(margin) +
        border('│') +
        ' ' +
        glyph +
        ' ' +
        styled +
        pad +
        ' ' +
        border('│'),
    );
  }
  lines.push(' '.repeat(margin) + border('╰' + '─'.repeat(boxWidth - 2) + '╯'));

  const mode = planMode
    ? p.fg('warning', 'plan · read-only', { bold: true })
    : autoApprove
      ? p.fg('success', 'auto-approve', { bold: true })
      : '';
  const pairs =
    w >= 64
      ? [
          ['enter', 'send'],
          ['/', 'commands'],
          ['@', 'files'],
          ['shift+tab', planMode ? 'exit plan' : 'plan'],
        ]
      : [
          ['/', 'commands'],
          ['@', 'files'],
          ['shift+tab', planMode ? 'exit' : 'plan'],
        ];
  let hint = mode ? mode + p.fg('dim', '  ·  ') : '';
  if (flash && flash.text) {
    const tone = flash.tone === 'success' ? 'success' : flash.tone === 'error' ? 'error' : 'warning';
    hint += p.fg(tone, String(flash.text), { bold: true });
  } else {
    hint += keyHint(p, pairs);
  }
  hint = ' '.repeat(margin) + truncateAnsi(hint, Math.max(4, w - margin - 1));
  lines.push(hint);

  const cursorRow = popupLines.length + 1 + (layout.cursorRow - scrollTop);
  const cursorCol = margin + 1 + 1 + 2 + layout.cursorCol;
  return {
    lines,
    cursor: { row: cursorRow, col: cursorCol },
    width: boxWidth,
    cursorRow: layout.cursorRow,
    totalRows,
  };
}
