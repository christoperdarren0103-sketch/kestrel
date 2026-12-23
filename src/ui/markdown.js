import { displayWidth, stripAnsi, wrapAnsiWords, wrapAnsiHard, truncateAnsi, truncate, padEnd, padStart } from '../util/text.js';

// ---------------------------------------------------------------------------
// Inline markdown
// ---------------------------------------------------------------------------

function styleKey(style) {
  return `${style.bold ? 1 : 0}${style.italic ? 1 : 0}${style.underline ? 1 : 0}${style.strike ? 1 : 0}|${style.fg || ''}|${style.bg || ''}`;
}

function pushSeg(out, text, style) {
  if (!text) return;
  const key = styleKey(style);
  const last = out[out.length - 1];
  if (last && last.key === key) last.text += text;
  else out.push({ text, style: { ...style }, key });
}

function isWordChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9]/.test(ch);
}

function findClosing(text, marker, from) {
  let idx = text.indexOf(marker, from);
  while (idx !== -1) {
    // Skip escaped markers.
    if (idx > 0 && text[idx - 1] === '\\') {
      idx = text.indexOf(marker, idx + 1);
      continue;
    }
    return idx;
  }
  return -1;
}

function parseInline(text, style, out) {
  let i = 0;
  const n = text.length;
  let plain = '';
  const flush = () => {
    if (plain) {
      pushSeg(out, plain, style);
      plain = '';
    }
  };
  while (i < n) {
    const ch = text[i];
    // Backslash escapes for punctuation.
    if (ch === '\\' && i + 1 < n && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    // Inline code
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      const marker = '`'.repeat(run);
      const close = text.indexOf(marker, i + run);
      if (close !== -1) {
        let code = text.slice(i + run, close).replace(/\n/g, ' ');
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') {
          code = code.slice(1, -1);
        }
        flush();
        if (code) {
          pushSeg(out, ` ${code} `, { ...style, fg: 'code', bg: 'codeBg' });
        } else {
          pushSeg(out, '  ', { ...style, fg: 'code', bg: 'codeBg' });
        }
        i = close + run;
        continue;
      }
      plain += marker;
      i += run;
      continue;
    }
    // Images: ![alt](url)
    if (ch === '!' && text[i + 1] === '[') {
      const closeBracket = text.indexOf(']', i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          flush();
          parseInline(alt || 'image', { ...style, underline: true, fg: 'info' }, out);
          if (url) pushSeg(out, ` (${url})`, { ...style, fg: 'dim' });
          i = closeParen + 1;
          continue;
        }
      }
      plain += ch;
      i++;
      continue;
    }
    // Links: [text](url)
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          flush();
          parseInline(label || url, { ...style, underline: true, fg: style.fg || 'info' }, out);
          if (url && url !== label) pushSeg(out, ` (${url})`, { ...style, fg: 'dim' });
          i = closeParen + 1;
          continue;
        }
      }
      plain += ch;
      i++;
      continue;
    }
    // Autolink: <https://...>
    if (ch === '<' && /^https?:\/\//i.test(text.slice(i + 1, i + 9))) {
      const close = text.indexOf('>', i + 1);
      if (close !== -1) {
        const url = text.slice(i + 1, close);
        flush();
        pushSeg(out, url, { ...style, underline: true, fg: style.fg || 'info' });
        i = close + 1;
        continue;
      }
    }
    // Bold **...** or __...__
    if (ch === '*' && text[i + 1] === '*') {
      const close = findClosing(text, '**', i + 2);
      if (close > i + 3) {
        flush();
        parseInline(text.slice(i + 2, close), { ...style, bold: true }, out);
        i = close + 2;
        continue;
      }
    }
    if (ch === '_' && text[i + 1] === '_' && !isWordChar(text[i - 1])) {
      const close = findClosing(text, '__', i + 2);
      if (close > i + 3 && !isWordChar(text[close + 2])) {
        flush();
        parseInline(text.slice(i + 2, close), { ...style, bold: true }, out);
        i = close + 2;
        continue;
      }
    }
    // Strikethrough ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const close = findClosing(text, '~~', i + 2);
      if (close > i + 2) {
        flush();
        parseInline(text.slice(i + 2, close), { ...style, strike: true }, out);
        i = close + 2;
        continue;
      }
    }
    // Italic *...*
    if (ch === '*') {
      // Do not treat a bullet-like " * " as italic start when it has no closing.
      const close = findClosing(text, '*', i + 1);
      if (close > i + 1 && text[i + 1] !== ' ' && text[close - 1] !== ' ') {
        flush();
        parseInline(text.slice(i + 1, close), { ...style, italic: true }, out);
        i = close + 1;
        continue;
      }
    }
    // Italic _..._ (word-boundary guarded)
    if (ch === '_' && !isWordChar(text[i - 1]) && !isWordChar(text[i + 1])) {
      const close = findClosing(text, '_', i + 1);
      if (close > i + 1 && !isWordChar(text[close + 1]) && text[i + 1] !== ' ' && text[close - 1] !== ' ') {
        flush();
        parseInline(text.slice(i + 1, close), { ...style, italic: true }, out);
        i = close + 1;
        continue;
      }
    }
    plain += ch;
    i++;
  }
  flush();
}

function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  if (h.length === 3) return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// Inline code is padded with a space for legibility against the background
// colour, but only where the padding does not collide with punctuation or
// existing whitespace: `run \`npm test\`.` must not become "run npm test .".
function padCodeSegments(segs) {
  const OPENERS = '([{';
  const CLOSERS = '.,;:!?)]}';
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.style.bg !== 'codeBg') continue;
    let text = seg.text;
    const prev = segs[i - 1];
    const next = segs[i + 1];
    const prevCh = prev ? prev.text[prev.text.length - 1] : '';
    const nextCh = next ? next.text[0] : '';
    if (!prev || /\s/.test(prevCh) || OPENERS.includes(prevCh)) text = text.replace(/^ /, '');
    if (!next || /\s/.test(nextCh) || CLOSERS.includes(nextCh)) text = text.replace(/ $/, '');
    if (text !== seg.text) {
      seg.text = text;
      seg.key = styleKey(seg.style);
    }
  }
}

// Render inline markdown to ANSI styled text using the active Painter palette.
export function renderInline(text, painter) {
  const segs = [];
  parseInline(String(text ?? ''), {}, segs);
  if (segs.length === 0) return '';
  padCodeSegments(segs);
  if (!painter.color) return segs.map((s) => s.text).join('');
  let out = '';
  for (const seg of segs) {
    const st = seg.style;
    const codes = [];
    if (st.bold) codes.push('1');
    if (st.italic) codes.push('3');
    if (st.underline) codes.push('4');
    if (st.strike) codes.push('9');
    if (st.fg) {
      const hex = painter.palette[st.fg] || st.fg;
      if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex)) {
        const [r, g, b] = hexToRgb(hex);
        codes.push(`38;2;${r};${g};${b}`);
      }
    }
    if (st.bg) {
      const hex = painter.palette[st.bg] || st.bg;
      if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex)) {
        const [r, g, b] = hexToRgb(hex);
        codes.push(`48;2;${r};${g};${b}`);
      }
    }
    if (codes.length === 0) out += seg.text;
    else out += `\x1b[${codes.join(';')}m${seg.text}\x1b[0m`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Markdown streaming renderer
// ---------------------------------------------------------------------------

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const TABLE_DELIM_CELL_RE = /^:?-{2,}:?$/;

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

export class MarkdownStream {
  constructor({ painter, cols = 80, write, firstPrefix = null, indent = '    ' }) {
    this.painter = painter;
    this.cols = Math.max(12, cols);
    this.contentWidth = Math.max(4, this.cols - indent.length);
    this.indent = indent;
    this.firstPrefix = firstPrefix !== null ? firstPrefix : '  ' + painter.fg('accent', '●', { bold: true }) + ' ';
    this.write = write || (() => {});
    this.buffer = '';
    this.started = false;
    this.finished = false;
    this.lastWasBlank = false;
    this.pendingGap = false;
    this.inCode = false;
    this.codeFence = '';
    this.codeLang = '';
    this.codeLines = [];
    this.tableLines = [];
    this.codeTick = 0;
  }

  push(delta) {
    if (this.finished || !delta) return;
    this.buffer += String(delta).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this._line(line);
    }
  }

  finish() {
    if (this.finished) return;
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this._line(line);
    }
    this._flushTable();
    if (this.inCode) this._closeCode();
    this.finished = true;
  }

  _prefix() {
    if (!this.started) {
      this.started = true;
      this.lastWasBlank = false;
      return this.firstPrefix;
    }
    return this.indent;
  }

  _raw(text) {
    this.write(text);
    this.lastWasBlank = false;
  }

  _emitStyled(styled, prefix = '') {
    this._raw(this._prefix() + prefix + styled);
  }

  _emitBlank() {
    if (!this.started || this.lastWasBlank) return;
    this.write('');
    this.lastWasBlank = true;
  }

  _ensureBlank() {
    if (this.started && !this.lastWasBlank) this._emitBlank();
  }

  _consumeGap() {
    if (this.pendingGap) {
      this.pendingGap = false;
      this._ensureBlank();
    }
  }

  _line(rawLine) {
    const p = this.painter;
    const line = rawLine.replace(/\r$/, '');

    if (this.inCode) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === this.codeFence[0] && close[1].length >= this.codeFence.length) {
        this._closeCode();
        return;
      }
      this._emitCodeLine(line);
      return;
    }

    // Table accumulation.
    if (TABLE_LINE_RE.test(line)) {
      if (this.tableLines.length === 0) this._consumeGap();
      this.tableLines.push(line);
      return;
    }
    if (this.tableLines.length > 0) {
      this._flushTable();
    }

    const fence = line.match(FENCE_RE);
    if (fence) {
      this._consumeGap();
      this._ensureBlank();
      this._openCode(fence[1], fence[2]);
      return;
    }
    if (line.trim() === '') {
      if (this.pendingGap) this.pendingGap = false;
      this._emitBlank();
      return;
    }
    this._consumeGap();
    this._renderBlockLine(line);
  }

  _renderBlockLine(line, { forceIndent = '' } = {}) {
    const p = this.painter;
    const cw = this.contentWidth - displayWidth(forceIndent);

    const heading = line.match(HEADING_RE);
    if (heading && !forceIndent) {
      const level = heading[1].length;
      const inline = renderInline(heading[2], p);
      let styled;
      if (level === 1) styled = p.underline(p.fg('accentStrong', inline, { bold: true }));
      else if (level === 2) styled = p.fg('accent', inline, { bold: true });
      else styled = p.bold(p.fg('text', inline));
      this._ensureBlank();
      for (const l of wrapAnsiWords(styled, cw)) this._emitStyled(l);
      this.pendingGap = true;
      return;
    }
    if (HR_RE.test(line) && !forceIndent) {
      this._ensureBlank();
      this._emitStyled(p.fg('border', '─'.repeat(Math.min(cw, 48))));
      this.pendingGap = true;
      return;
    }
    const quote = line.match(QUOTE_RE);
    if (quote) {
      const inner = quote[1];
      const bar = p.fg('accentDim', '│ ');
      if (!inner.trim()) {
        this._emitStyled(bar.trimEnd());
        return;
      }
      const styled = renderInline(inner, p);
      const lines = wrapAnsiWords(styled, Math.max(4, cw - 2));
      for (const l of lines) this._emitStyled(l, forceIndent + bar);
      return;
    }
    const bullet = line.match(BULLET_RE);
    if (bullet) {
      const depth = Math.min(3, Math.floor(bullet[1].replace(/\t/g, '  ').length / 2));
      const lead = forceIndent + '  '.repeat(depth);
      let text = bullet[2];
      let glyph = '•';
      const task = text.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        glyph = task[1].toLowerCase() === 'x' ? '☑' : '☐';
        text = task[2];
      }
      const marker = p.fg('accent', glyph) + ' ';
      const markerW = 2;
      const avail = Math.max(4, cw - displayWidth(lead) - markerW);
      const styled = renderInline(text, p);
      const lines = wrapAnsiWords(styled, avail);
      for (let i = 0; i < lines.length; i++) {
        this._emitStyled(lines[i], lead + (i === 0 ? marker : '  '));
      }
      return;
    }
    const ordered = line.match(ORDERED_RE);
    if (ordered) {
      const depth = Math.min(3, Math.floor(ordered[1].replace(/\t/g, '  ').length / 2));
      const lead = forceIndent + '  '.repeat(depth);
      const marker = p.fg('accent', `${ordered[2]}.`) + ' ';
      const markerW = ordered[2].length + 2;
      const avail = Math.max(4, cw - displayWidth(lead) - markerW);
      const styled = renderInline(ordered[3], p);
      const lines = wrapAnsiWords(styled, avail);
      for (let i = 0; i < lines.length; i++) {
        this._emitStyled(lines[i], lead + (i === 0 ? marker : ' '.repeat(markerW)));
      }
      return;
    }
    const text = forceIndent ? line : line.replace(/^\s+/, '');
    const styled = renderInline(text, p);
    for (const l of wrapAnsiWords(styled, Math.max(4, cw))) {
      this._emitStyled(l, forceIndent);
    }
  }

  _openCode(fence, lang) {
    this.inCode = true;
    this.codeFence = fence;
    this.codeLang = lang || '';
    const label = truncate((this.codeLang || 'code').slice(0, 24), Math.max(1, this.contentWidth - 4));
    const top = this.painter.fg('accentDim', '╭─') + ' ' + this.painter.fg('muted', label);
    this._emitStyled(top);
  }

  _emitCodeLine(line) {
    const p = this.painter;
    const bar = p.fg('accentDim', '│');
    const expanded = line.replace(/\t/g, '  ');
    const inner = Math.max(4, this.contentWidth - 2);
    if (expanded === '') {
      this._emitStyled(bar);
      return;
    }
    const styled = p.fg('code', expanded);
    const chunks = wrapAnsiHard(styled, inner);
    for (const chunk of chunks) {
      this._emitStyled(chunk, bar + ' ');
    }
  }

  _closeCode() {
    this.inCode = false;
    this.codeFence = '';
    this._emitStyled(this.painter.fg('accentDim', '╰─'));
    this.pendingGap = true;
  }

  _flushTable() {
    if (this.tableLines.length === 0) return;
    const rawLines = this.tableLines;
    this.tableLines = [];
    const p = this.painter;
    const rows = rawLines.map(splitTableRow);
    const valid =
      rows.length >= 2 &&
      rows[1].length > 0 &&
      rows[1].every((c) => TABLE_DELIM_CELL_RE.test(c.trim()));
    if (!valid) {
      for (const line of rawLines) this._renderBlockLine(line);
      return;
    }
    const colCount = Math.min(rows[0].length, rows[1].length, 12);
    const aligns = [];
    for (let c = 0; c < colCount; c++) {
      const d = rows[1][c] || '';
      if (d.startsWith(':') && d.endsWith(':')) aligns.push('center');
      else if (d.endsWith(':')) aligns.push('right');
      else aligns.push('left');
    }
    const header = rows[0].slice(0, colCount).map((c) => c || '');
    const body = rows.slice(2).map((r) => {
      const out = [];
      for (let c = 0; c < colCount; c++) out.push(r[c] || '');
      return out;
    });
    const allRows = [header, ...body];
    const rendered = allRows.map((r) => r.map((c) => renderInline(c, p)));
    const widths = [];
    for (let c = 0; c < colCount; c++) {
      let w = 3;
      for (const r of rendered) w = Math.max(w, displayWidth(stripAnsi(r[c])));
      widths.push(w);
    }
    // Minimum table size with 3-char columns.
    const minTotal = widths.reduce((a, w) => a + Math.max(1, Math.min(w, 3)), 0) + 3 * colCount + 1;
    if (minTotal > this.contentWidth) {
      for (const line of rawLines) this._renderBlockLine(line);
      return;
    }
    let total = widths.reduce((a, b) => a + b, 0) + 3 * colCount + 1;
    while (total > this.contentWidth) {
      let widest = 0;
      for (let c = 1; c < colCount; c++) if (widths[c] > widths[widest]) widest = c;
      if (widths[widest] <= 3) break;
      widths[widest]--;
      total--;
    }
    const border = (l, m, r) => p.fg('border', l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
    const fitCell = (cell, w, align) => {
      let s = cell;
      if (displayWidth(stripAnsi(s)) > w) s = truncateAnsi(s, w);
      const pad = Math.max(0, w - displayWidth(stripAnsi(s)));
      if (align === 'right') return ' '.repeat(pad) + s;
      if (align === 'center') {
        const left = Math.floor(pad / 2);
        return ' '.repeat(left) + s + ' '.repeat(pad - left);
      }
      return s + ' '.repeat(pad);
    };
    const rowLine = (cells, isHeader) => {
      const parts = [];
      for (let c = 0; c < colCount; c++) {
        const cell = fitCell(cells[c], widths[c], aligns[c]);
        parts.push(isHeader ? p.fg('text', cell, { bold: true }) : cell);
      }
      return p.fg('border', '│') + ' ' + parts.join(' ' + p.fg('border', '│') + ' ') + ' ' + p.fg('border', '│');
    };
    this._consumeGap();
    this._ensureBlank();
    this._emitStyled(border('┌', '┬', '┐'));
    this._emitStyled(rowLine(rendered[0], true));
    this._emitStyled(border('├', '┼', '┤'));
    for (let r = 1; r < rendered.length; r++) this._emitStyled(rowLine(rendered[r], false));
    this._emitStyled(border('└', '┴', '┘'));
    this.pendingGap = true;
  }
}

// Render markdown to lines without streaming (used by tests and docs).
export function renderMarkdown(markdown, painter, cols = 80) {
  const lines = [];
  const stream = new MarkdownStream({ painter, cols, write: (l) => lines.push(l) });
  stream.push(markdown);
  stream.finish();
  return lines;
}
