import { displayWidth, padEnd, truncate, truncateAnsi, wrapLongLine, wrapWordsText } from '../util/text.js';

// Styled inline hint: [['enter', 'send'], ['esc', 'cancel']]
export function keyHint(painter, pairs) {
  return pairs
    .map(([key, label]) => `${painter.fg('accent', key, { bold: true })} ${painter.fg('muted', label)}`)
    .join(painter.fg('dim', '  ·  '));
}

function frameTop(painter, width, title) {
  const p = painter;
  const maxTitle = Math.max(0, width - 6);
  const t = truncate(String(title || ''), maxTitle);
  const tw = displayWidth(t);
  const fill = Math.max(0, width - 5 - tw);
  return `${p.fg('border', '╭─')} ${p.fg('accent', t, { bold: true })}${' '}${p.fg('border', '─'.repeat(fill) + '╮')}`;
}

function frameBottom(painter, width) {
  return painter.fg('border', '╰' + '─'.repeat(Math.max(0, width - 2)) + '╯');
}

// Build a framed menu/list panel plus a hint row below it. Rows are windowed
// around selectedIndex so the panel never grows past maxRows content rows.
export function buildMenuPanel({
  painter,
  cols,
  title = '',
  rows = [],
  selectedIndex = 0,
  hintPairs = null,
  maxRows = 8,
  hintPrefix = null,
}) {
  const p = painter;
  const width = Math.max(12, Math.min(cols, 84));
  const inner = width - 2;
  const contentWidth = Math.max(1, inner - 2); // one space of padding each side
  const total = rows.length;
  const visibleMax = Math.max(1, Math.min(maxRows, total));
  const sel = Math.max(0, Math.min(selectedIndex, Math.max(0, total - 1)));
  let start = 0;
  if (total > visibleMax) {
    start = Math.max(0, Math.min(sel - Math.floor(visibleMax / 2), total - visibleMax));
  }
  const visible = rows.slice(start, start + visibleMax);
  const hasDesc = visible.some((r) => r.description);
  // Compute label column width from all visible rows.
  let labelW;
  if (!hasDesc) {
    labelW = contentWidth;
  } else {
    const maxLabel = visible.reduce((m, r) => Math.max(m, displayWidth(r.label)), 0);
    labelW = Math.min(maxLabel, Math.max(8, Math.floor(contentWidth * 0.48)));
    labelW = Math.min(labelW, Math.max(4, contentWidth - 12));
  }
  const descW = hasDesc ? contentWidth - labelW - 2 : 0;
  const lines = [];
  const titleText = total > visibleMax ? `${title}  ${sel + 1}/${total}` : title;
  lines.push(frameTop(p, width, titleText));
  for (let i = 0; i < visible.length; i++) {
    const row = visible[i];
    const absolute = start + i;
    const selected = absolute === sel;
    let body;
    if (selected) {
      if (hasDesc && descW > 1) {
        const label = padEnd(truncate(row.label, labelW), labelW);
        const desc = padEnd(truncate(row.description || '', descW), descW);
        const text = ' ' + label + '  ' + desc + ' ';
        body = p.bg('selectionBg', text, { fg: 'selectionFg', bold: true });
      } else {
        const label = padEnd(truncate(row.label, contentWidth), contentWidth);
        body = p.bg('selectionBg', ' ' + label + ' ', { fg: 'selectionFg', bold: true });
      }
    } else if (hasDesc && descW > 1) {
      const label = padEnd(truncate(row.label, labelW), labelW);
      const desc = padEnd(truncate(row.description || '', descW), descW);
      body = ' ' + p.fg(row.tone || 'accent', label, { bold: true }) + '  ' + p.fg('muted', desc) + ' ';
    } else {
      const label = padEnd(truncate(row.label, contentWidth), contentWidth);
      body = ' ' + p.fg(row.tone || 'accent', label, { bold: true }) + ' ';
    }
    lines.push(p.fg('border', '│') + body + p.fg('border', '│'));
  }
  lines.push(frameBottom(p, width));
  if (hintPairs) {
    const prefix = hintPrefix
      ? `${p.fg('dim', hintPrefix)}  `
      : total > visibleMax
        ? `${p.fg('dim', `${sel + 1}/${total}`)}  `
        : '  ';
    const hint = prefix + keyHint(p, hintPairs);
    lines.push('  ' + truncateAnsi(hint, Math.max(4, cols - 3)));
  }
  return { lines, width, visibleCount: visible.length, windowStart: start };
}

// Build a modal info/permission panel from plain body lines.
export function buildPermissionPanel({ painter, cols, rows, title, bodyLines = [], hintPairs = null }) {
  const p = painter;
  const width = Math.max(16, Math.min(cols, 88));
  const inner = width - 2;
  const textWidth = Math.max(4, inner - 2);
  const lines = [frameTop(p, width, title)];
  const rendered = [];
  for (const raw of bodyLines) {
    const line = String(raw ?? '');
    if (line === '') {
      rendered.push({ text: '', tone: 'plain' });
      continue;
    }
    let tone = 'plain';
    let text = line;
    if (/^\s*\+/.test(line)) tone = 'add';
    else if (/^\s*-/.test(line)) tone = 'del';
    else if (/^\s*\$/.test(line)) tone = 'cmd';
    else if (/^\s*…/.test(line)) tone = 'dim';
    else if (/^\s{2}/.test(line)) tone = 'dim';
    const chunks = wrapLongLine(text, textWidth);
    for (const chunk of chunks) rendered.push({ text: chunk, tone });
  }
  const maxBody = Math.max(3, rows - 5); // top+bottom borders + hint line + cursor margin
  let shown = rendered;
  if (rendered.length > maxBody) {
    const tail = Math.min(Math.floor(maxBody / 3), 2);
    const head = Math.max(1, maxBody - tail - 1);
    shown = [
      ...rendered.slice(0, head),
      { text: `… ${rendered.length - head - tail} more lines …`, tone: 'dim' },
      ...rendered.slice(rendered.length - tail),
    ];
  }
  for (const item of shown) {
    const padded = padEnd(item.text, inner - 2);
    let styled;
    if (item.tone === 'add') styled = p.bg('addBg', p.fg('add', ' ' + padded + ' '));
    else if (item.tone === 'del') styled = p.bg('delBg', p.fg('del', ' ' + padded + ' '));
    else if (item.tone === 'cmd') styled = p.fg('accent', ' ' + padded + ' ', { bold: true });
    else if (item.tone === 'dim') styled = p.fg('muted', ' ' + padded + ' ');
    else styled = ' ' + padded + ' ';
    lines.push(p.fg('border', '│') + styled + p.fg('border', '│'));
  }
  lines.push(frameBottom(p, width));
  if (hintPairs) {
    lines.push('  ' + truncateAnsi(keyHint(p, hintPairs), Math.max(4, cols - 3)));
  }
  return { lines, width };
}

// A slim rule with an optional inline label, used for headers and summaries.
export function rule(painter, width, label = '') {
  const p = painter;
  if (!label) return p.fg('border', '─'.repeat(Math.max(0, width)));
  const labelText = ` ${label} `;
  const lw = displayWidth(labelText);
  if (lw >= width) return p.fg('border', '─'.repeat(Math.max(0, width)));
  return p.fg('border', '──') + p.fg('muted', labelText) + p.fg('border', '─'.repeat(Math.max(0, width - lw - 2)));
}

export { wrapWordsText };
