// Display-width aware text helpers. No dependencies: wide characters, combining
// marks and ANSI SGR sequences are handled explicitly.

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SGR_RE = /^\x1b\[([0-9;]*)m$/;

export function stripAnsi(str) {
  return String(str).replace(ANSI_RE, '');
}

function isWide(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x1f680 && cp <= 0x1f6ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

function isZeroWidth(cp) {
  return (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0xfe0e ||
    cp === 0xfe0f ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

export function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isZeroWidth(cp)) return 0;
  return isWide(cp) ? 2 : 1;
}

export function displayWidth(str) {
  const plain = stripAnsi(str);
  let width = 0;
  for (const ch of plain) {
    width += charWidth(ch.codePointAt(0));
  }
  return width;
}

export function truncate(str, width, ellipsis = '…') {
  const plain = String(str);
  if (width <= 0) return '';
  if (displayWidth(plain) <= width) return plain;
  const ellW = displayWidth(ellipsis);
  if (width <= ellW) return ellipsis.slice(0, width);
  const target = width - ellW;
  let out = '';
  let w = 0;
  for (const ch of plain) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

// Truncate a string that may contain ANSI escape sequences. Keeps escape
// sequences and closes with a reset when needed.
export function truncateAnsi(str, width, ellipsis = '…') {
  const s = String(str);
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  const ellW = displayWidth(ellipsis);
  const target = width <= ellW ? 0 : width - ellW;
  let out = '';
  let w = 0;
  let i = 0;
  let sawAnsi = false;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(s);
      if (m && m.index === i) {
        out += m[0];
        sawAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(cp);
    if (w + cw > target) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  out += ellipsis;
  if (sawAnsi) out += '\x1b[0m';
  return out;
}

export function padEnd(str, width) {
  const w = displayWidth(str);
  return w >= width ? str : str + ' '.repeat(width - w);
}

export function padStart(str, width) {
  const w = displayWidth(str);
  return w >= width ? str : ' '.repeat(width - w) + str;
}

// Hard character wrap that ignores ANSI sequences for width. Returns plain lines
// only when the input has no escape sequences.
export function wrapLongLine(line, width) {
  const max = Math.max(1, width);
  const out = [];
  let cur = '';
  let w = 0;
  for (const ch of String(line)) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > max && cur !== '') {
      out.push(cur);
      cur = '';
      w = 0;
    }
    cur += ch;
    w += cw;
  }
  out.push(cur);
  return out.length ? out : [''];
}

// Word wrap plain text, preserving explicit newlines and indentation.
export function wrapWordsText(text, width) {
  const max = Math.max(1, width);
  const result = [];
  for (const rawLine of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (rawLine === '') {
      result.push('');
      continue;
    }
    const indentMatch = rawLine.match(/^[ \t]*/);
    const indent = indentMatch ? indentMatch[0].replace(/\t/g, '  ') : '';
    const content = rawLine.slice(indentMatch ? indentMatch[0].length : 0);
    if (content === '') {
      result.push(indent);
      continue;
    }
    // Collapse runs of whitespace inside the line.
    const words = content.trim().split(/\s+/);
    let line = indent;
    let lineW = displayWidth(indent);
    const contIndent = indent;
    for (const word of words) {
      const ww = displayWidth(word);
      const sep = line === contIndent ? 0 : 1;
      if (lineW + sep + ww <= max) {
        line += (sep ? ' ' : '') + word;
        lineW += sep + ww;
      } else if (line === contIndent) {
        // Word longer than the whole line.
        const chunks = wrapLongLine(word, max - lineW);
        for (let i = 0; i < chunks.length; i++) {
          if (i === chunks.length - 1) {
            line += chunks[i];
            lineW += displayWidth(chunks[i]);
            if (lineW >= max) lineW = max;
            // If it exactly filled the line, next word starts fresh.
            if (displayWidth(line) >= max) {
              result.push(line);
              line = contIndent;
              lineW = displayWidth(contIndent);
            }
          } else {
            result.push(line + chunks[i]);
            line = contIndent;
            lineW = displayWidth(contIndent);
          }
        }
      } else {
        result.push(line);
        line = contIndent + word;
        lineW = displayWidth(line);
        if (lineW > max) {
          const chunks = wrapLongLine(line, max);
          for (let i = 0; i < chunks.length - 1; i++) result.push(chunks[i]);
          line = chunks[chunks.length - 1];
          lineW = displayWidth(line);
        }
      }
    }
    if (line !== contIndent || content === '') result.push(line);
  }
  return result.length ? result : [''];
}

// Split a styled string into tokens: ANSI sequences (zero width) and characters.
function tokenizeAnsi(str) {
  const tokens = [];
  let i = 0;
  const s = String(str);
  while (i < s.length) {
    if (s[i] === '\x1b') {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(s);
      if (m && m.index === i) {
        tokens.push({ ansi: m[0] });
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    tokens.push({ ch, w: charWidth(cp) });
    i += ch.length;
  }
  return tokens;
}

function nextSgr(active, seq) {
  const m = SGR_RE.exec(seq);
  if (!m) return active;
  const params = m[1];
  if (params === '' || params === '0' || params === '00') return '';
  return active + seq;
}

// ANSI-aware hard wrap. Each returned line is self-contained: styles restarted
// after the prefix and reset before the line ends.
export function wrapAnsiHard(styled, width, prefix = '', continuation = prefix) {
  const max = Math.max(1, width);
  const tokens = tokenizeAnsi(styled);
  const out = [];
  let active = '';
  let line = '';
  let lineW = 0;
  let first = true;
  const startLine = () => {
    line = (first ? prefix : continuation) + active;
    lineW = 0;
    first = false;
  };
  const endLine = () => {
    out.push(line + '\x1b[0m');
    line = '';
    lineW = 0;
  };
  startLine();
  for (const t of tokens) {
    if (t.ansi !== undefined) {
      active = nextSgr(active, t.ansi);
      line += t.ansi;
      continue;
    }
    if (t.ch === '\n') {
      endLine();
      startLine();
      continue;
    }
    if (lineW + t.w > max && lineW > 0) {
      endLine();
      startLine();
    }
    line += t.ch;
    lineW += t.w;
  }
  out.push(line + '\x1b[0m');
  return out;
}

// Word-wrap a styled string. Every word is made self-contained so that a style
// spanning several words survives wrapping. Whitespace runs collapse to one
// space (use wrapAnsiHard for code).
export function wrapAnsiWords(styled, width) {
  const max = Math.max(1, width);
  const tokens = tokenizeAnsi(styled);
  // Build words as self-contained styled strings.
  let active = '';
  let words = [];
  let cur = '';
  let curW = 0;
  let curHasAnsi = false;
  const flush = () => {
    if (curW > 0 || stripAnsi(cur).length > 0) {
      words.push({ text: cur + '\x1b[0m', width: curW });
    }
    cur = '';
    curW = 0;
  };
  for (const t of tokens) {
    if (t.ansi !== undefined) {
      active = nextSgr(active, t.ansi);
      cur += t.ansi;
      curHasAnsi = true;
      continue;
    }
    if (t.ch === '\n') {
      flush();
      words.push({ newline: true });
      continue;
    }
    if (t.ch === ' ' || t.ch === '\t') {
      flush();
      continue;
    }
    if (cur === '' && active) {
      cur += active;
      curHasAnsi = true;
    }
    cur += t.ch;
    curW += t.w;
  }
  flush();
  // Remove space-only artifacts and collapse leading newlines sensibly.
  const lines = [];
  let line = '';
  let lineW = 0;
  const pushLine = () => {
    lines.push(line === '' ? '' : line + '\x1b[0m');
    line = '';
    lineW = 0;
  };
  for (const item of words) {
    if (item.newline) {
      pushLine();
      continue;
    }
    if (item.width > max) {
      if (lineW > 0) pushLine();
      const chunks = wrapAnsiHard(item.text, max);
      for (let i = 0; i < chunks.length; i++) {
        if (i === chunks.length - 1) {
          // Leave the last chunk open so the following word can share the line.
          line = chunks[i].replace(/\x1b\[0m$/, '');
          lineW = displayWidth(line);
          if (lineW >= max) pushLine();
        } else {
          lines.push(chunks[i]);
        }
      }
      continue;
    }
    if (lineW === 0) {
      line = item.text;
      lineW = item.width;
    } else if (lineW + 1 + item.width <= max) {
      line += ' ' + item.text;
      lineW += 1 + item.width;
    } else {
      pushLine();
      line = item.text;
      lineW = item.width;
    }
  }
  if (lineW > 0 || lines.length === 0 || line !== '') pushLine();
  // Drop a trailing empty line created by a final explicit newline only if the
  // caller gave us nothing else; explicit newlines elsewhere stay.
  return lines;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

export function formatTokens(n) {
  if (!Number.isFinite(n)) return '0';
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
}

export function shortPath(path, cwd, max = 48) {
  const norm = String(path).replace(/\\/g, '/');
  const base = String(cwd).replace(/\\/g, '/').replace(/\/$/, '');
  let display = norm;
  if (norm === base) display = '.';
  else if (norm.startsWith(base + '/')) display = norm.slice(base.length + 1);
  return truncate(display, max);
}

export function slugify(text, max = 48) {
  const s = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, max).replace(/-+$/g, '') || 'session';
}

export function isTermux(env = process.env) {
  return Boolean(env.TERMUX_VERSION) || String(env.PREFIX || '').includes('com.termux');
}
