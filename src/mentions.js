import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveUserPath, displayPath, expandHome, KestrelError } from './paths.js';
import { walkFiles } from './tools/walk.js';
import { isBinaryBuffer } from './tools/fs-util.js';

export const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_ATTACH_BYTES = 256 * 1024;
const MAX_TOTAL_TEXT_BYTES = 512 * 1024;
const MAX_ATTACHMENTS = 12;
const TRAILING_PUNCT = '.,;:!?)]}';

async function statOrNull(p) {
  try {
    return await fsp.stat(p);
  } catch {
    return null;
  }
}

// Extract "@path" and '@"quoted path"' tokens that resolve to existing files.
export async function resolveMentions(text, cwd) {
  const out = [];
  const seen = new Set();
  const re = /(^|\s)@(?:"([^"\n]+)"|([^\s]+))/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const quoted = m[2] !== undefined;
    let candidate = quoted ? m[2] : m[3];
    if (!candidate) continue;
    if (quoted) {
      const abs = resolveUserPath(candidate, cwd);
      const st = await statOrNull(abs);
      if (st && st.isFile() && !seen.has(abs)) {
        seen.add(abs);
        out.push({ raw: m[0].trim(), input: candidate, abs });
      }
      continue;
    }
    // Unquoted paths may have trailing punctuation that is not part of the file.
    const tries = [candidate];
    let trimmed = candidate;
    while (trimmed.length > 1 && TRAILING_PUNCT.includes(trimmed[trimmed.length - 1])) {
      trimmed = trimmed.slice(0, -1);
      tries.push(trimmed);
    }
    for (const t of tries) {
      if (!t) continue;
      const abs = resolveUserPath(t, cwd);
      const st = await statOrNull(abs);
      if (st && st.isFile()) {
        if (!seen.has(abs)) {
          seen.add(abs);
          out.push({ raw: m[0].trim(), input: t, abs });
        }
        break;
      }
    }
  }
  return out;
}

async function readAttachment(abs, { cwd, source, notes }) {
  const st = await statOrNull(abs);
  const shown = displayPath(abs, cwd);
  if (!st) {
    notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'file not found' });
    return null;
  }
  if (!st.isFile()) {
    notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'not a regular file' });
    return null;
  }
  const ext = path.extname(abs).toLowerCase();
  const mediaType = IMAGE_TYPES[ext];
  if (mediaType) {
    if (st.size > MAX_IMAGE_BYTES) {
      notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'image is larger than 5 MB' });
      return null;
    }
    const data = await fsp.readFile(abs);
    return {
      block: { type: 'image', mediaType, data: data.toString('base64'), name: path.basename(abs) },
      info: { path: abs, display: shown, kind: 'image', bytes: st.size, name: path.basename(abs), source },
    };
  }
  if (st.size > MAX_TEXT_ATTACH_BYTES) {
    notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'text file is larger than 256 KB' });
    return null;
  }
  const buf = await fsp.readFile(abs);
  if (isBinaryBuffer(buf)) {
    notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'binary file (attach images as .png/.jpg/.gif/.webp)' });
    return null;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    notes.push({ path: abs, display: shown, kind: 'skipped', reason: 'not valid UTF-8 text' });
    return null;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return {
    block: { type: 'text', text: `<attached_file path="${shown}">\n${text}\n</attached_file>` },
    info: { path: abs, display: shown, kind: 'text', bytes: st.size, source },
    textBytes: buf.length,
  };
}

// Build canonical user content blocks: original text, attached text files, then
// images. Explicit extraAttachments (from --attach) may be absolute/~/relative.
export async function buildUserMessage(text, { cwd, extraAttachments = [] } = {}) {
  const blocks = [{ type: 'text', text: String(text) }];
  const attachments = [];
  const skipped = [];
  const notes = [];
  const seen = new Set();
  let totalTextBytes = 0;
  let count = 0;

  const handle = async (abs, source, { missingIsNote = false } = {}) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    if (count >= MAX_ATTACHMENTS) {
      notes.push({ path: abs, display: displayPath(abs, cwd), kind: 'skipped', reason: `limit of ${MAX_ATTACHMENTS} attachments reached` });
      return;
    }
    if (!missingIsNote) {
      const st = await statOrNull(abs);
      if (!st) return; // unresolved @mention: leave it as plain text
    }
    // Reserve text budget before reading.
    const st = await statOrNull(abs);
    const ext = path.extname(abs).toLowerCase();
    if (st && st.isFile() && !IMAGE_TYPES[ext] && st.size + totalTextBytes > MAX_TOTAL_TEXT_BYTES) {
      notes.push({ path: abs, display: displayPath(abs, cwd), kind: 'skipped', reason: 'total text attachment limit (512 KB) reached' });
      return;
    }
    const res = await readAttachment(abs, { cwd, source, notes });
    if (!res) return;
    totalTextBytes += res.textBytes || 0;
    count++;
    if (res.info.kind === 'image') {
      attachments.push(res.info);
      // Images go after all text context; collected separately below.
      imageBlocks.push(res.block);
    } else {
      attachments.push(res.info);
      blocks.push(res.block);
    }
  };
  const imageBlocks = [];

  const mentions = await resolveMentions(text, cwd);
  for (const mention of mentions) await handle(mention.abs, 'mention');

  for (const extra of extraAttachments) {
    const raw = typeof extra === 'string' ? extra : extra.path;
    const abs = resolveUserPath(raw, cwd);
    const st = await statOrNull(abs);
    if (!st) {
      if (typeof extra === 'string' || !extra.optional) {
        throw new KestrelError(`Attachment not found: ${raw}`, {
          code: 'ATTACHMENT_NOT_FOUND',
          hint: 'Check the path passed to --attach.',
        });
      }
      notes.push({ path: abs, display: displayPath(abs, cwd), kind: 'skipped', reason: 'file not found' });
      continue;
    }
    await handle(abs, 'attach', { missingIsNote: true });
  }

  for (const img of imageBlocks) blocks.push(img);
  for (const note of notes) {
    skipped.push(note);
    blocks.push({ type: 'text', text: `[Attachment skipped: ${note.display} (${note.reason})]` });
  }
  return { blocks, attachments, skipped };
}

export function attachmentSummary(attachments, skipped, maxWidth = 80) {
  const parts = [];
  for (const a of attachments) parts.push(`${a.display} (${a.kind})`);
  for (const s of skipped) parts.push(`${s.display} skipped: ${s.reason}`);
  const line = parts.join(' · ');
  if (line.length <= maxWidth) return line;
  return line.slice(0, Math.max(0, maxWidth - 1)) + '…';
}

// ---------------- File completion index for @ mentions ----------------

export async function buildFileIndex(cwd, { maxFiles = 6000 } = {}) {
  try {
    const { files, dirs } = await walkFiles(cwd, {
      includeHidden: true,
      includeIgnored: false,
      wantDirs: true,
      maxFiles,
    });
    const items = [];
    for (const d of dirs) {
      if (d === '.git' || d.startsWith('.git/')) continue;
      items.push({ path: d, type: 'dir', depth: d.split('/').length });
    }
    for (const f of files) {
      items.push({ path: f, type: 'file', depth: f.split('/').length });
    }
    return items;
  } catch {
    return [];
  }
}

function fuzzyScore(query, target) {
  // Subsequence match: every query character appears in order. Lower is better.
  let qi = 0;
  let gaps = 0;
  let last = -1;
  for (let i = 0; i < target.length && qi < query.length; i++) {
    if (target[i] === query[qi]) {
      if (last !== -1) gaps += i - last - 1;
      last = i;
      qi++;
    }
  }
  if (qi !== query.length) return -1;
  return gaps;
}

export function searchFileCompletions(index, rawQuery, limit = 8) {
  let q = String(rawQuery || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const scored = [];
  for (const item of index) {
    const p = item.path.toLowerCase();
    const base = p.slice(p.lastIndexOf('/') + 1);
    const isDir = item.type === 'dir';
    let score = -Infinity;
    if (q === '') {
      score = 1000 - item.depth * 20 - (isDir ? 2 : 0) - p.length * 0.01;
    } else if (q.endsWith('/')) {
      if (p.startsWith(q)) {
        const rest = p.slice(q.length);
        const direct = !rest.includes('/');
        score = (direct ? 1200 : 900) - rest.length * 0.05 - (isDir ? 2 : 0);
      }
    } else {
      const slash = q.lastIndexOf('/');
      const dirPart = slash >= 0 ? q.slice(0, slash + 1) : '';
      const basePart = slash >= 0 ? q.slice(slash + 1) : q;
      if (p.startsWith(q)) score = 1100 - p.length * 0.02 - (isDir ? 2 : 0);
      else if (p.startsWith(dirPart) && base.startsWith(basePart)) {
        // A direct child of the typed directory whose name starts with the query.
        const rest = p.slice(dirPart.length);
        score = 1000 - rest.length * 0.05 - (isDir ? 2 : 0);
      } else if (base.startsWith(basePart) && basePart) {
        score = 850 - item.depth * 8 - p.length * 0.02 - (isDir ? 2 : 0);
      } else if (p.includes(q)) {
        score = 700 - p.indexOf(q) - p.length * 0.01;
      } else if (base.includes(basePart) && basePart) {
        score = 600 - base.indexOf(basePart) - p.length * 0.01;
      } else {
        const f = fuzzyScore(q.replace(/\s+/g, ''), p);
        if (f >= 0) score = 450 - f - p.length * 0.02;
      }
    }
    if (score !== -Infinity) scored.push({ ...item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit);
}

export function formatMentionPath(relPath, type = 'file') {
  let p = String(relPath).replace(/\\/g, '/');
  if (type === 'dir' && !p.endsWith('/')) p += '/';
  const needsQuotes = /\s/.test(p);
  const token = needsQuotes ? `@"${p}"` : `@${p}`;
  return type === 'dir' ? token : `${token} `;
}
