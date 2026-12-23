import { displayWidth, padEnd, truncate, truncateAnsi, wrapWordsText, formatDuration, formatTokens } from '../util/text.js';
import { relativeTime } from '../paths.js';
import { attachmentSummary } from '../mentions.js';
import { COMMANDS, commandLabel } from '../commands.js';
import { keyHint } from './widgets.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Shorten a path or identifier in the middle so both the start and the end
// stay readable on narrow terminals.
export function shortenMiddle(text, width) {
  const s = String(text ?? '');
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  if (width === 1) return truncate(s, 1);
  const ell = '…';
  const avail = width - 1;
  const head = Math.ceil(avail * 0.55);
  const tail = avail - head;
  // Build from code points so surrogate pairs are never split.
  const chars = [...s];
  let left = '';
  let w = 0;
  for (const ch of chars) {
    const cw = displayWidth(ch);
    if (w + cw > head) break;
    left += ch;
    w += cw;
  }
  let right = '';
  w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = displayWidth(chars[i]);
    if (w + cw > tail) break;
    right = chars[i] + right;
    w += cw;
  }
  return left + ell + right;
}

function wrapPlain(text, width) {
  return wrapWordsText(String(text ?? ''), Math.max(4, width));
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

export function renderBanner({
  painter,
  cols = 80,
  version = '0.1.0',
  providerLabel = '',
  model = '',
  cwd = '',
  theme = 'ember',
  sessionId = '',
  planMode = false,
  autoApprove = false,
}) {
  const p = painter;
  const width = Math.max(12, cols);
  const boxWidth = Math.max(18, Math.min(width - 4, 84));
  const inner = boxWidth - 4;
  const lines = [];
  const border = (s) => p.fg('border', s);
  lines.push('  ' + border('╭' + '─'.repeat(boxWidth - 2) + '╮'));
  const row = (content) => {
    const clipped = truncateAnsi(content, inner);
    lines.push('  ' + border('│') + ' ' + padEnd(clipped, inner) + ' ' + border('│'));
  };

  const title = p.fg('accentStrong', '◆ Kestrel', { bold: true });
  row(title + p.fg('dim', `  v${version}`));
  row(p.fg('muted', 'Coding agent for your terminal'));
  row('');

  const modelText = `${providerLabel ? providerLabel + ' / ' : ''}${model || 'unknown'}`;
  const info = [
    ['model', modelText],
    ['workspace', String(cwd || '')],
    ['session', `${sessionId || 'new'} · ${theme} theme`],
  ];
  const aligned = inner >= 38;
  if (aligned) {
    const labelW = 9;
    const valueW = Math.max(8, inner - labelW - 1);
    const modelValue = truncate(modelText, valueW);
    const wsValue = shortenMiddle(String(cwd || ''), valueW);
    const sessValue = truncate(`${sessionId || 'new'} · ${theme} theme`, valueW);
    row(p.fg('dim', padEnd('model', labelW)) + ' ' + p.fg('text', modelValue));
    row(p.fg('dim', padEnd('workspace', labelW)) + ' ' + p.fg('muted', wsValue));
    row(p.fg('dim', padEnd('session', labelW)) + ' ' + p.fg('muted', sessValue));
  } else {
    for (const [label, value] of info) {
      row(p.fg('dim', label));
      if (label === 'workspace') row(p.fg('muted', shortenMiddle(value, inner)));
      else row(p.fg(label === 'model' ? 'text' : 'muted', truncate(value, inner)));
    }
  }
  if (planMode || autoApprove) {
    const flags = [];
    if (planMode) flags.push(p.fg('warning', 'plan mode · read-only'));
    if (autoApprove) flags.push(p.fg('success', 'auto-approve · no prompts'));
    row(flags.join(p.fg('dim', '  ·  ')));
  }
  lines.push('  ' + border('╰' + '─'.repeat(boxWidth - 2) + '╯'));

  const hintPairs =
    width >= 62
      ? [
          ['/', 'commands'],
          ['@', 'files or images'],
          ['shift+tab', 'plan mode'],
          ['/help', 'shortcuts'],
        ]
      : [
          ['/', 'commands'],
          ['@', 'files'],
          ['shift+tab', 'plan'],
          ['/help', 'keys'],
        ];
  lines.push('  ' + truncateAnsi(keyHint(p, hintPairs), Math.max(4, width - 3)));
  return lines;
}

// ---------------------------------------------------------------------------
// Conversation blocks
// ---------------------------------------------------------------------------

export function renderUserLines({ painter, text = '', attachments = [], skipped = [], cols = 80 }) {
  const p = painter;
  const lines = [];
  const raw = String(text ?? '');
  const textLines = raw.split('\n');
  if (raw.length > 0) {
    lines.push('  ' + p.fg('accent', '❯', { bold: true }) + ' ' + p.fg('bright', textLines[0]));
    for (let i = 1; i < textLines.length; i++) {
      lines.push('    ' + p.fg('bright', textLines[i]));
    }
  } else {
    lines.push('  ' + p.fg('accent', '❯', { bold: true }));
  }
  if ((attachments && attachments.length > 0) || (skipped && skipped.length > 0)) {
    const summary = attachmentSummary(attachments || [], skipped || [], 100000);
    const wrapped = wrapPlain(summary, Math.max(8, cols - 7));
    for (let i = 0; i < wrapped.length; i++) {
      if (i === 0) lines.push('    ' + p.fg('info', '↳ ') + p.fg('muted', wrapped[i]));
      else lines.push('      ' + p.fg('muted', wrapped[i]));
    }
  }
  return lines;
}

const TOOL_LABELS = {
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  list_files: 'List',
  grep: 'Search',
  run_command: 'Shell',
};

export function toolLabel(name) {
  return TOOL_LABELS[name] || String(name || 'tool');
}

function paintDisplayLine(painter, text, tone) {
  const p = painter;
  switch (tone) {
    case 'error':
      return p.fg('error', text);
    case 'warning':
      return p.fg('warning', text);
    case 'success':
      return p.fg('success', text);
    case 'add':
    case 'diff-add':
      return p.fg('add', text);
    case 'del':
    case 'diff-del':
      return p.fg('del', text);
    case 'info':
      return p.fg('info', text);
    case 'dim':
      return p.fg('dim', text);
    case 'muted':
      return p.fg('muted', text);
    case 'text':
      return p.fg('text', text);
    case 'code':
      return p.fg('code', text);
    case 'accent':
      return p.fg('accent', text, { bold: true });
    default:
      return p.fg('muted', text);
  }
}

export function renderToolLines({ painter, cols = 80, call, outcome }) {
  const p = painter;
  const width = Math.max(20, cols);
  const display = (outcome && outcome.display) || {};
  const ok = Boolean(outcome && outcome.ok);
  const denied = Boolean(outcome && outcome.denied);
  const warnTone = display.tone === 'warning' || denied;
  const label = toolLabel(call && call.name);
  const targetRaw = String(display.target != null ? display.target : '').replace(/\s+/g, ' ').trim();
  const maxTarget = Math.max(8, width - 2 - 2 - 1 - label.length - 2);
  const target = truncate(targetRaw, maxTarget);
  const color = ok ? 'tool' : warnTone ? 'warning' : 'error';
  const glyphColor = ok ? 'accent' : color;
  let first = '  ' + p.fg(glyphColor, '●') + ' ' + p.fg(color, label, { bold: true });
  if (target) first += p.fg('muted', `(${target})`);
  const lines = [truncateAnsi(first, width - 1)];

  const meta = String(display.meta || '');
  const detailLines = Array.isArray(display.lines) ? display.lines : [];
  const arrow = p.fg('dim', '↳ ');
  const metaTone = ok ? 'muted' : warnTone ? 'warning' : 'error';
  let arrowUsed = false;
  if (meta) {
    lines.push('    ' + arrow + paintDisplayLine(p, truncate(meta, Math.max(8, width - 7)), metaTone));
    arrowUsed = true;
  }
  const detailWidth = Math.max(8, width - 7);
  for (const entry of detailLines) {
    const raw = typeof entry === 'string' ? entry : entry && entry.text != null ? String(entry.text) : '';
    if (raw === '' && meta) {
      lines.push('');
      continue;
    }
    const tone = entry && typeof entry === 'object' ? entry.tone : 'muted';
    const clipped = truncate(raw, detailWidth);
    const painted = paintDisplayLine(p, clipped, tone);
    if (!meta && !arrowUsed) {
      lines.push('    ' + arrow + painted);
      arrowUsed = true;
    } else {
      lines.push('      ' + painted);
    }
  }
  return lines;
}

export function renderTurnMeta({ painter, durationMs = 0, usage = {}, rounds = 1 }) {
  const p = painter;
  const parts = [formatDuration(durationMs || 0)];
  if (rounds > 1) parts.push(`${rounds} rounds`);
  const inTok = Number(usage && usage.inputTokens) || 0;
  const outTok = Number(usage && usage.outputTokens) || 0;
  parts.push(`${formatTokens(inTok)} in / ${formatTokens(outTok)} out`);
  return '    ' + p.fg('success', '✓') + ' ' + p.fg('muted', parts.join(' · '));
}

export function renderNoticeLines({ painter, level = 'warning', text = '', cols = 80 }) {
  const p = painter;
  const tone = level === 'error' ? 'error' : level === 'info' ? 'info' : 'warning';
  const glyph = level === 'error' ? '✗' : level === 'info' ? 'i' : '!';
  const prefix = '  ' + p.fg(tone, glyph, { bold: true }) + ' ';
  const wrapped = wrapPlain(text, Math.max(8, cols - 5));
  const lines = [];
  for (let i = 0; i < wrapped.length; i++) {
    lines.push((i === 0 ? prefix : '    ') + p.fg(tone, wrapped[i]));
  }
  return lines;
}

export function renderErrorLines({ painter, error, cols = 80 }) {
  const p = painter;
  const message = error && error.message ? String(error.message) : String(error ?? 'Unknown error');
  const hint = error && error.hint ? String(error.hint) : '';
  const lines = [];
  const wrapped = wrapPlain(message, Math.max(8, cols - 5));
  for (let i = 0; i < wrapped.length; i++) {
    lines.push((i === 0 ? '  ' + p.fg('error', '✗', { bold: true }) + ' ' : '    ') + p.fg('error', wrapped[i]));
  }
  if (hint) {
    const hintLines = wrapPlain(hint, Math.max(8, cols - 8));
    for (let i = 0; i < hintLines.length; i++) {
      lines.push((i === 0 ? '    ' + p.fg('info', '→ ') : '      ') + p.fg('muted', hintLines[i]));
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Help / status
// ---------------------------------------------------------------------------

function renderDefinitionRows(p, rows, cols, { labelTone = 'accent', descTone = 'text', indent = 2, bold = true } = {}) {
  const out = [];
  if (rows.length === 0) return out;
  const labelW = rows.reduce((m, r) => Math.max(m, displayWidth(r.label)), 0);
  const aligned = cols >= indent + labelW + 2 + 24;
  for (const row of rows) {
    if (aligned) {
      const descW = Math.max(10, cols - indent - labelW - 2);
      const descLines = row.desc ? wrapPlain(row.desc, descW) : [''];
      out.push(
        ' '.repeat(indent) +
          padEnd(p.fg(labelTone, row.label, { bold }), labelW) +
          '  ' +
          p.fg(descTone, descLines[0] || ''),
      );
      for (let i = 1; i < descLines.length; i++) {
        out.push(' '.repeat(indent + labelW + 2) + p.fg(descTone, descLines[i]));
      }
    } else {
      out.push(' '.repeat(indent) + p.fg(labelTone, row.label, { bold }));
      if (row.desc) {
        const descW = Math.max(10, cols - indent - 4);
        for (const l of wrapPlain(row.desc, descW)) {
          out.push(' '.repeat(indent + 2) + p.fg(descTone, l));
        }
      }
    }
  }
  return out;
}

export const SHORTCUTS = [
  { label: 'enter', desc: 'Send the message (or run the selected command)' },
  { label: 'shift+enter / ctrl+j', desc: 'Insert a new line. On terminals that cannot tell Shift+Enter apart, use Ctrl+J' },
  { label: 'tab', desc: 'Complete the highlighted command or file path' },
  { label: '↑ / ↓', desc: 'Move through menus and prompt history; in a multi-line prompt, move between lines' },
  { label: 'esc', desc: 'Close a menu, or interrupt Kestrel while it is working' },
  { label: 'shift+tab', desc: 'Toggle plan mode (read-only research and planning)' },
  { label: 'ctrl+c', desc: 'Clear the input, interrupt a running turn, or press twice on an empty prompt to exit' },
  { label: 'ctrl+u / ctrl+k / ctrl+w', desc: 'Delete to line start / to line end / the previous word' },
  { label: 'ctrl+l', desc: 'Redraw the prompt' },
  { label: '@path', desc: 'Attach a text file or image to your message (quote paths with spaces: @"my file.txt")' },
  { label: '/', desc: 'Open the command menu' },
];

export function renderHelpLines({ painter, cols = 80, commands = COMMANDS, shortcuts = SHORTCUTS }) {
  const p = painter;
  const lines = [];
  lines.push('  ' + p.fg('accentStrong', 'Commands', { bold: true }));
  lines.push(
    ...renderDefinitionRows(
      p,
      commands.map((cmd) => ({ label: commandLabel(cmd), desc: cmd.description })),
      cols,
      { labelTone: 'accent', descTone: 'text' },
    ),
  );
  lines.push('');
  lines.push('  ' + p.fg('accentStrong', 'Keys', { bold: true }));
  lines.push(
    ...renderDefinitionRows(
      p,
      shortcuts.map((s) => ({ label: s.label, desc: s.desc })),
      cols,
      { labelTone: 'tool', descTone: 'muted' },
    ),
  );
  lines.push('');
  lines.push('  ' + p.fg('accentStrong', 'Good to know', { bold: true }));
  const tips = [
    'Kestrel has full filesystem access: reads outside the workspace, and every write or shell command, ask for approval unless you pre-approve them.',
    'Plan mode is read-only. Research and agree on an approach first, then press Shift+Tab to make changes.',
    'File edits are checkpointed. /undo restores the files changed in the last turn, but it cannot reverse commands or other side effects.',
    'Press a in a permission prompt to allow that tool for the rest of the session.',
  ];
  const tipW = Math.max(10, cols - 6);
  for (const tip of tips) {
    const wrapped = wrapPlain(tip, tipW);
    for (let i = 0; i < wrapped.length; i++) {
      lines.push((i === 0 ? '  ' + p.fg('dim', '· ') : '    ') + p.fg('muted', wrapped[i]));
    }
  }
  return lines;
}

export function renderSessionListLines({ painter, cols = 80, sessions = [], currentId = '', limit = 12 }) {
  const p = painter;
  const lines = [];
  const shown = sessions.slice(0, limit);
  for (const s of shown) {
    const isCurrent = Boolean(currentId && s.id === currentId);
    const tag = isCurrent ? ' · current' : '';
    const titleW = Math.max(8, cols - 13 - displayWidth(tag));
    const title = truncate(s.title || 'New session', titleW);
    lines.push(
      '  ' +
        p.fg('accent', s.id, { bold: true }) +
        '  ' +
        p.fg('bright', title) +
        p.fg('dim', tag),
    );
    const model = s.model ? (s.provider ? `${s.provider}/${s.model}` : s.model) : 'no model';
    const count = Number(s.messageCount) || 0;
    const meta = `${relativeTime(s.updatedAt)} · ${count} message${count === 1 ? '' : 's'} · ${model} · ${shortenMiddle(s.cwd || '', 32)}`;
    const wrapped = wrapPlain(meta, Math.max(10, cols - 8));
    for (let i = 0; i < wrapped.length; i++) {
      lines.push((i === 0 ? '      ' : '      ') + p.fg('muted', wrapped[i]));
    }
  }
  if (sessions.length > limit) {
    lines.push('  ' + p.fg('dim', `… ${sessions.length - limit} older saved session${sessions.length - limit === 1 ? '' : 's'}`));
  }
  return lines;
}

export function renderKeyValueLines({ painter, cols = 80, title = '', rows = [] }) {
  const p = painter;
  const lines = [];
  if (title) lines.push('  ' + p.fg('accentStrong', title, { bold: true }));
  const labelW = rows.reduce((m, r) => Math.max(m, displayWidth(r[0])), 0);
  for (const [key, value, tone] of rows) {
    const label = ' '.repeat(2) + p.fg('dim', padEnd(key, labelW)) + p.fg('dim', '  ');
    const valTone = tone || 'text';
    const prefixW = 2 + labelW + 2;
    const valW = Math.max(8, cols - prefixW - 1);
    const raw = String(value ?? '');
    const valText = raw.includes('\n') ? raw.split('\n')[0] : raw;
    const clipped = truncate(valText, valW);
    const painted =
      valTone === 'error'
        ? p.fg('error', clipped)
        : valTone === 'warning'
          ? p.fg('warning', clipped)
          : valTone === 'success'
            ? p.fg('success', clipped)
            : valTone === 'muted'
              ? p.fg('muted', clipped)
              : valTone === 'accent'
                ? p.fg('accent', clipped)
                : p.fg('text', clipped);
    lines.push(label + painted);
  }
  return lines;
}
