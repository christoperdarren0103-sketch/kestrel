import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export class KestrelError extends Error {
  constructor(message, { code = 'KESTREL_ERROR', hint = '', cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'KestrelError';
    this.code = code;
    this.hint = hint;
  }
}

export function isWindows() {
  return process.platform === 'win32';
}

export { isTermux } from './util/text.js';

export function expandHome(input, home = os.homedir()) {
  let s = String(input);
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

export function resolveUserPath(input, cwd = process.cwd()) {
  const expanded = expandHome(String(input));
  return path.resolve(cwd, expanded);
}

export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Resolve symlinks for an existing path, or for the nearest existing ancestor
// when the leaf does not exist yet. Used so a symlink inside the workspace
// cannot silently turn an "inside" read or write into an outside one.
export function realPathOrSelf(input) {
  const abs = path.resolve(String(input));
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInsideReal(child, parent) {
  return isInside(realPathOrSelf(child), realPathOrSelf(parent));
}

export function displayPath(abs, cwd) {
  const rel = path.relative(cwd, abs);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return abs;
}

export function getConfigDir(env = process.env) {
  if (env.KESTREL_HOME) return path.resolve(expandHome(env.KESTREL_HOME, env.HOME || env.USERPROFILE || os.homedir()));
  if (process.platform === 'win32') {
    const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'kestrel');
  }
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'kestrel');
}

export function getDataDir(env = process.env) {
  if (env.KESTREL_HOME) return path.resolve(expandHome(env.KESTREL_HOME, env.HOME || env.USERPROFILE || os.homedir()));
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'kestrel');
  }
  const base = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'kestrel');
}

export function getPaths(env = process.env) {
  const configDir = getConfigDir(env);
  const dataDir = getDataDir(env);
  return {
    configDir,
    dataDir,
    configFile: path.join(configDir, 'config.json'),
    sessionsDir: path.join(dataDir, 'sessions'),
    blobsDir: path.join(dataDir, 'checkpoints'),
    historyFile: path.join(dataDir, 'history.json'),
  };
}

export async function ensureDir(dir, mode = 0o700) {
  await fsp.mkdir(dir, { recursive: true, mode });
  if (process.platform !== 'win32') {
    try {
      await fsp.chmod(dir, mode);
    } catch {
      // Best effort: some filesystems (e.g. shared Termux storage) reject chmod.
    }
  }
}

export function ensureDirSync(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, mode);
    } catch {
      // ignore
    }
  }
}

export async function atomicWrite(file, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  await ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await fsp.open(tmp, 'w', mode);
    await handle.writeFile(data);
    await handle.close();
    handle = null;
    if (process.platform !== 'win32') {
      try {
        await fsp.chmod(tmp, mode);
      } catch {
        // ignore
      }
    }
    await fsp.rename(tmp, file);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
    try {
      await fsp.unlink(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function readJsonFile(file, fallback = null) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    if (err instanceof SyntaxError) {
      throw new KestrelError(`Invalid JSON in ${file}`, {
        code: 'BAD_JSON',
        hint: 'Fix the file by hand, or move it aside and run `kestrel setup`.',
        cause: err,
      });
    }
    throw err;
  }
}

export function readJsonFileSync(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    if (err instanceof SyntaxError) {
      throw new KestrelError(`Invalid JSON in ${file}`, {
        code: 'BAD_JSON',
        hint: 'Fix the file by hand, or move it aside and run `kestrel setup`.',
        cause: err,
      });
    }
    throw err;
  }
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function relativeTime(iso, now = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return 'unknown';
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}
