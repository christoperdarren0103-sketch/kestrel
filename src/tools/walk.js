import fsp from 'node:fs/promises';
import path from 'node:path';

export const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.cache',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.idea',
  '.gradle',
  '.dart_tool',
  '.terraform',
  '.kestrel-home',
]);

const globCache = new Map();

function escapeRegex(ch) {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

export function globToRegExp(pattern) {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  let raw = String(pattern || '').trim().replace(/\\/g, '/');
  while (raw.startsWith('./')) raw = raw.slice(2);
  const anchored = raw.startsWith('/');
  if (anchored) raw = raw.slice(1);
  if (raw.endsWith('/')) raw += '**';
  let hasSlash = raw.includes('/');
  let re = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (ch === '[') {
      const end = raw.indexOf(']', i + 1);
      if (end === -1) {
        re += '\\[';
        i++;
      } else {
        let cls = raw.slice(i + 1, end);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end + 1;
      }
    } else if (ch === '{') {
      const end = raw.indexOf('}', i + 1);
      if (end === -1) {
        re += '\\{';
        i++;
      } else {
        const alts = raw
          .slice(i + 1, end)
          .split(',')
          .map((a) => a.split('').map(escapeRegex).join(''));
        re += `(?:${alts.join('|')})`;
        i = end + 1;
      }
    } else {
      re += escapeRegex(ch);
      i++;
    }
  }
  let full;
  if (!hasSlash && !anchored) full = `(?:^|/)${re}$`;
  else full = `^${re}$`;
  const regex = new RegExp(full);
  if (globCache.size > 500) globCache.clear();
  globCache.set(pattern, regex);
  return regex;
}

export function matchesGlob(relPath, pattern) {
  if (!pattern) return true;
  const p = String(relPath).replace(/\\/g, '/');
  return globToRegExp(pattern).test(p);
}

// Walk a directory tree, skipping dependency/build folders and optionally
// hidden entries. Symlinks are not followed to avoid cycles and surprises.
export async function walkFiles(root, { includeHidden = false, includeIgnored = false, maxFiles = 20000, wantDirs = false, signal } = {}) {
  const files = [];
  const dirs = [];
  let truncated = false;
  const rootAbs = path.resolve(root);
  const stack = [''];
  while (stack.length > 0) {
    if (signal && signal.aborted) break;
    const relDir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(relDir ? path.join(rootAbs, relDir) : rootAbs, { withFileTypes: true });
    } catch (err) {
      if (relDir === '') throw err;
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = [];
    for (const entry of entries) {
      if (signal && signal.aborted) break;
      const name = entry.name;
      if (name === '.' || name === '..') continue;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (entry.isDirectory()) {
        if (!includeIgnored && IGNORED_DIRS.has(name)) continue;
        if (!includeHidden && name.startsWith('.')) continue;
        if (wantDirs) dirs.push(rel);
        subdirs.push(rel);
      } else if (entry.isFile()) {
        if (!includeHidden && name.startsWith('.')) continue;
        if (!includeIgnored && /\.(pyc|pyo|o|a|so|dylib|dll|exe|class|jar|wasm)$/i.test(name)) continue;
        if (files.length >= maxFiles) {
          truncated = true;
          continue;
        }
        files.push(rel);
      }
    }
    // Push in reverse so traversal stays alphabetical.
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
  files.sort((a, b) => a.localeCompare(b));
  dirs.sort((a, b) => a.localeCompare(b));
  return { files, dirs, truncated };
}

export function isHiddenRel(rel) {
  return String(rel)
    .split('/')
    .some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');
}
