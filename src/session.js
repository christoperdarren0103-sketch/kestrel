import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getPaths, ensureDir, atomicWrite, readJsonFile, KestrelError, sha256 } from './paths.js';

const ID_RE = /^[a-zA-Z0-9_-]+$/;

function nowIso() {
  return new Date().toISOString();
}

export function titleFromMessages(messages) {
  for (const msg of messages || []) {
    if (msg.role !== 'user') continue;
    for (const block of msg.content || []) {
      if (block.type === 'text' && block.text) {
        const first = block.text.split('\n').map((l) => l.trim()).find(Boolean);
        if (first) {
          const clean = first.replace(/\s+/g, ' ');
          return clean.length > 64 ? clean.slice(0, 63) + '…' : clean;
        }
      }
    }
  }
  return '';
}

export function normalizeSession(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const messages = Array.isArray(s.messages) ? s.messages : [];
  return {
    version: 1,
    id: String(s.id || crypto.randomBytes(4).toString('hex')),
    title: String(s.title || titleFromMessages(messages) || 'New session'),
    createdAt: s.createdAt || nowIso(),
    updatedAt: s.updatedAt || s.createdAt || nowIso(),
    cwd: String(s.cwd || process.cwd()),
    provider: String(s.provider || ''),
    model: String(s.model || ''),
    summary: String(s.summary || ''),
    messages,
    checkpoints: Array.isArray(s.checkpoints) ? s.checkpoints : [],
  };
}

export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  // Rough heuristic: ~4 characters per token for English and code.
  return Math.ceil(text.length / 4);
}

export function estimateConversationTokens(session) {
  let total = estimateTokens(session.summary || '');
  for (const msg of session.messages || []) {
    for (const block of msg.content || []) {
      if (block.type === 'text') total += estimateTokens(block.text) + 4;
      else if (block.type === 'image') total += 1100;
      else if (block.type === 'tool_use') total += estimateTokens(block.name || '') + estimateTokens(block.input || {}) + 8;
      else if (block.type === 'tool_result') total += estimateTokens(typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')) + 8;
    }
  }
  return total;
}

export class SessionStore {
  constructor({ paths = getPaths() } = {}) {
    this.paths = paths;
    this.sessionsDir = paths.sessionsDir;
  }

  async _ensure() {
    await ensureDir(this.sessionsDir);
  }

  _fileFor(id) {
    return path.join(this.sessionsDir, `${id}.json`);
  }

  async _newId() {
    for (let i = 0; i < 20; i++) {
      const id = crypto.randomBytes(4).toString('hex');
      try {
        await fsp.access(this._fileFor(id));
      } catch {
        return id;
      }
    }
    return crypto.randomBytes(8).toString('hex');
  }

  async newSession({ cwd = process.cwd(), provider = '', model = '', title = '' } = {}) {
    await this._ensure();
    const ts = nowIso();
    return {
      version: 1,
      id: await this._newId(),
      title: title || 'New session',
      createdAt: ts,
      updatedAt: ts,
      cwd,
      provider,
      model,
      summary: '',
      messages: [],
      checkpoints: [],
    };
  }

  async save(session) {
    await this._ensure();
    let id = session.id && ID_RE.test(session.id) ? session.id : '';
    if (!id) {
      id = await this._newId();
      session.id = id;
    }
    if (!session.title || session.title === 'New session') {
      const derived = titleFromMessages(session.messages);
      if (derived) session.title = derived;
    }
    session.updatedAt = nowIso();
    const clean = normalizeSession(session);
    await atomicWrite(this._fileFor(id), JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
    return clean;
  }

  async _resolveId(idOrPrefix) {
    const key = String(idOrPrefix || '').trim().replace(/\.json$/i, '');
    if (!key) throw new KestrelError('Session id is required.', { code: 'NO_SESSION_ID' });
    if (!ID_RE.test(key)) throw new KestrelError(`Invalid session id "${idOrPrefix}".`, { code: 'BAD_SESSION_ID' });
    try {
      await fsp.access(this._fileFor(key));
      return key;
    } catch {
      // fall through to prefix search
    }
    let names = [];
    try {
      names = (await fsp.readdir(this.sessionsDir)).filter((n) => n.endsWith('.json'));
    } catch {
      names = [];
    }
    const matches = names.map((n) => n.slice(0, -5)).filter((n) => n.startsWith(key));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new KestrelError(`Session id "${key}" is ambiguous (${matches.length} matches).`, {
        code: 'AMBIGUOUS_SESSION',
        hint: `Matches: ${matches.slice(0, 6).join(', ')}${matches.length > 6 ? ', …' : ''}`,
      });
    }
    throw new KestrelError(`No saved session matches "${idOrPrefix}".`, {
      code: 'NO_SESSION',
      hint: 'Run `kestrel sessions` to list saved sessions.',
    });
  }

  async load(idOrPrefix) {
    await this._ensure();
    const id = await this._resolveId(idOrPrefix);
    const file = this._fileFor(id);
    const raw = await readJsonFile(file, null);
    if (!raw) throw new KestrelError(`No saved session matches "${idOrPrefix}".`, { code: 'NO_SESSION' });
    const session = normalizeSession({ ...raw, id });
    session.title = raw.title || titleFromMessages(session.messages) || 'New session';
    return session;
  }

  async list() {
    await this._ensure();
    let names = [];
    try {
      names = (await fsp.readdir(this.sessionsDir)).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(this.sessionsDir, name), 'utf8'));
        const s = normalizeSession({ ...raw, id: name.slice(0, -5) });
        out.push({
          id: s.id,
          title: raw.title || titleFromMessages(s.messages) || 'New session',
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          cwd: s.cwd,
          provider: s.provider,
          model: s.model,
          messageCount: s.messages.length,
          summary: s.summary,
          session: s,
        });
      } catch {
        // Ignore corrupt or unreadable session files when listing.
      }
    }
    out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return out;
  }

  async latest() {
    const all = await this.list();
    return all.length ? all[0].session : null;
  }

  async delete(idOrPrefix) {
    const id = await this._resolveId(idOrPrefix);
    await fsp.unlink(this._fileFor(id));
    return id;
  }
}

export function exportSessionMarkdown(session) {
  const lines = [];
  lines.push(`# ${session.title || 'Kestrel session'}`);
  lines.push('');
  lines.push(`- Session: \`${session.id}\``);
  lines.push(`- Model: \`${session.provider || '?'} / ${session.model || '?'}\``);
  lines.push(`- Workspace: \`${session.cwd || ''}\``);
  lines.push(`- Created: ${session.createdAt || ''}`);
  lines.push(`- Updated: ${session.updatedAt || ''}`);
  lines.push('');
  if (session.summary) {
    lines.push('## Conversation summary');
    lines.push('');
    lines.push(session.summary.trim());
    lines.push('');
  }
  const truncateBlock = (text, limit = 5000) => {
    const s = String(text ?? '');
    return s.length > limit ? `${s.slice(0, limit)}\n… [truncated ${s.length - limit} characters]` : s;
  };
  for (const msg of session.messages || []) {
    const blocks = msg.content || [];
    if (msg.role === 'assistant') {
      const texts = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text);
      const tools = blocks.filter((b) => b.type === 'tool_use');
      if (texts.length > 0) {
        lines.push('## Assistant');
        lines.push('');
        lines.push(texts.join('\n\n'));
        lines.push('');
      }
      for (const t of tools) {
        lines.push(`**Tool call** \`${t.name}\``);
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify(t.input || {}, null, 2));
        lines.push('```');
        lines.push('');
      }
    } else {
      const texts = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text);
      const images = blocks.filter((b) => b.type === 'image');
      const tools = blocks.filter((b) => b.type === 'tool_result');
      if (texts.length > 0) {
        lines.push('## User');
        lines.push('');
        lines.push(texts.join('\n\n'));
        lines.push('');
      }
      for (const img of images) {
        lines.push(`*[image attached: ${img.name || img.mediaType || 'image'}]*`);
        lines.push('');
      }
      for (const t of tools) {
        lines.push(`**Tool result**${t.is_error ? ' (error)' : ''}`);
        lines.push('');
        lines.push('```text');
        lines.push(truncateBlock(typeof t.content === 'string' ? t.content : JSON.stringify(t.content ?? '')));
        lines.push('```');
        lines.push('');
      }
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export async function loadHistory(paths = getPaths(), max = 200) {
  try {
    const raw = await readJsonFile(paths.historyFile, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => typeof x === 'string').slice(-max);
  } catch {
    return [];
  }
}

export async function saveHistory(history, paths = getPaths(), max = 200) {
  try {
    await ensureDir(paths.dataDir);
    const arr = Array.isArray(history) ? history.filter((x) => typeof x === 'string').slice(-max) : [];
    await atomicWrite(paths.historyFile, JSON.stringify(arr, null, 2) + '\n', { mode: 0o600 });
  } catch {
    // History is a convenience; never fail a session over it.
  }
}
