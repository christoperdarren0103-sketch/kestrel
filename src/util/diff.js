// Small line diff used for edit previews and permission prompts.

export function splitDiffLines(text) {
  const norm = String(text ?? '').replace(/\r\n/g, '\n');
  if (norm === '') return [];
  const lines = norm.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsOps(a, b) {
  const n = a.length;
  const m = b.length;
  const ops = [];
  if (n === 0) {
    for (const line of b) ops.push({ type: 'add', text: line });
    return ops;
  }
  if (m === 0) {
    for (const line of a) ops.push({ type: 'del', text: line });
    return ops;
  }
  // Dynamic programming on the trimmed middle. For very large rewrites fall
  // back to a simple delete-all/add-all block.
  if (n * m > 4_000_000) {
    for (const line of a) ops.push({ type: 'del', text: line });
    for (const line of b) ops.push({ type: 'add', text: line });
    return ops;
  }
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i * w + j] = dp[(i + 1) * w + j + 1] + 1;
      else dp[i * w + j] = Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push({ type: 'del', text: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'del', text: a[i++] });
  while (j < m) ops.push({ type: 'add', text: b[j++] });
  return ops;
}

export function diffLines(beforeText, afterText) {
  const a = splitDiffLines(beforeText);
  const b = splitDiffLines(afterText);
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops = [];
  for (let k = 0; k < prefix; k++) ops.push({ type: 'same', text: a[k] });
  ops.push(...lcsOps(midA, midB));
  for (let k = a.length - suffix; k < a.length; k++) ops.push({ type: 'same', text: a[k] });

  let oldLine = 1;
  let newLine = 1;
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === 'same') {
      op.oldLine = oldLine++;
      op.newLine = newLine++;
    } else if (op.type === 'del') {
      op.oldLine = oldLine++;
      op.newLine = null;
      removed++;
    } else {
      op.oldLine = null;
      op.newLine = newLine++;
      added++;
    }
  }
  return { ops, added, removed };
}

// Return a compact preview around changed lines, capped at maxLines display rows.
export function previewDiff(ops, { context = 1, maxLines = 12 } = {}) {
  const changed = [];
  for (let i = 0; i < ops.length; i++) if (ops[i].type !== 'same') changed.push(i);
  if (changed.length === 0) return [];
  const ranges = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    if (ranges.length && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  const out = [];
  let lastShown = -1;
  for (const [start, end] of ranges) {
    if (lastShown >= 0 && start > lastShown + 1) {
      if (out.length >= maxLines) break;
      out.push({ type: 'gap', text: '…' });
    }
    for (let i = start; i <= end; i++) {
      if (out.length >= maxLines) {
        if (out[out.length - 1].type !== 'gap') out.push({ type: 'gap', text: '…' });
        return out;
      }
      out.push(ops[i]);
    }
    lastShown = end;
  }
  return out;
}

export function formatDiffForPrompt(ops, { context = 1, maxLines = 10 } = {}) {
  const preview = previewDiff(ops, { context, maxLines });
  return preview.map((op) => {
    if (op.type === 'gap') return '  …';
    if (op.type === 'add') return `+ ${op.text}`;
    if (op.type === 'del') return `- ${op.text}`;
    return `  ${op.text}`;
  });
}

export function diffTone(type) {
  if (type === 'add') return 'diff-add';
  if (type === 'del') return 'diff-del';
  if (type === 'gap') return 'dim';
  return 'dim';
}
