import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;

export function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function statOrNull(p) {
  try {
    return await fsp.stat(p);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

export async function readTextFile(absPath, { maxBytes = MAX_TEXT_FILE_BYTES } = {}) {
  const st = await statOrNull(absPath);
  if (!st) return { exists: false, buffer: null, text: '', hasBom: false, mode: null, size: 0 };
  if (st.isDirectory()) {
    const err = new Error(`"${absPath}" is a directory, not a file.`);
    err.code = 'EISDIR';
    throw err;
  }
  if (!st.isFile()) {
    const err = new Error(`"${absPath}" is not a regular file.`);
    err.code = 'ENOTFILE';
    throw err;
  }
  if (st.size > maxBytes) {
    const err = new Error(`File is too large (${st.size} bytes; limit ${maxBytes} bytes).`);
    err.code = 'ETOOLARGE';
    throw err;
  }
  const buffer = await fsp.readFile(absPath);
  if (isBinaryBuffer(buffer)) {
    const err = new Error('File appears to be binary. Use run_command for binary tools, or attach it as an image with @path.');
    err.code = 'EBINARY';
    throw err;
  }
  let text;
  try {
    // Use ignoreBOM: true to preserve the BOM in the decoded output so we can detect it.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    const err = new Error('File is not valid UTF-8 text.');
    err.code = 'ENOTUTF8';
    throw err;
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  if (hasBom) text = text.slice(1);
  return { exists: true, buffer, text, hasBom, mode: st.mode, size: st.size };
}

// Write a project file atomically, preserving permissions of an existing file.
export async function writeProjectFile(absPath, data, { mode = null, preserveModeFrom = null } = {}) {
  const dir = path.dirname(absPath);
  await fsp.mkdir(dir, { recursive: true });
  const existing = await statOrNull(absPath);
  if (existing && existing.isDirectory()) {
    const err = new Error(`"${absPath}" is a directory, not a file.`);
    err.code = 'EISDIR';
    throw err;
  }
  let fileMode = mode;
  if (fileMode === null) {
    if (existing && existing.isFile()) fileMode = existing.mode & 0o777;
    else if (preserveModeFrom) fileMode = preserveModeFrom & 0o777;
    else fileMode = 0o644;
  }
  const tmp = path.join(
    dir,
    `.${path.basename(absPath)}.kestrel-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  let handle = null;
  try {
    handle = await fsp.open(tmp, 'w', fileMode);
    await handle.writeFile(data);
    await handle.close();
    handle = null;
    if (process.platform !== 'win32') {
      try {
        await fsp.chmod(tmp, fileMode);
      } catch {
        // ignore
      }
    }
    try {
      await fsp.rename(tmp, absPath);
    } catch (err) {
      // Windows can refuse to replace an open file; fall back to direct write.
      if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EACCES'].includes(err.code)) {
        await fsp.writeFile(absPath, data);
        await fsp.unlink(tmp).catch(() => {});
      } else {
        throw err;
      }
    }
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function normalizeToLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

export function restoreLineEndings(lfText, crlf) {
  return crlf ? lfText.replace(/\n/g, '\r\n') : lfText;
}

export function errorMessage(err) {
  if (!err) return 'Unknown error';
  if (err.code === 'ENOENT') return `File or directory not found: ${err.path || ''}`.trim();
  if (err.code === 'EACCES' || err.code === 'EPERM') return `Permission denied: ${err.path || ''}`.trim();
  return err.message || String(err);
}

export function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
