import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256, atomicWrite, ensureDir, KestrelError } from './paths.js';
import { statOrNull, writeProjectFile } from './tools/fs-util.js';

export const MAX_CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024;

// Stores before-images of files in a content-addressed blob directory and keeps
// per-turn checkpoint actions in the session object.
export class CheckpointManager {
  constructor({ blobsDir, enabled = true }) {
    this.blobsDir = blobsDir;
    this.enabled = enabled;
    this.currentTurn = null;
  }

  beginTurn() {
    this.currentTurn = null;
  }

  async _saveBlob(hash, buffer) {
    await ensureDir(this.blobsDir);
    const file = path.join(this.blobsDir, hash);
    const existing = await statOrNull(file);
    if (existing && existing.isFile()) return;
    await atomicWrite(file, buffer, { mode: 0o600 });
  }

  async _readBlob(hash) {
    const file = path.join(this.blobsDir, hash);
    const buf = await fsp.readFile(file);
    if (sha256(buf) !== hash) {
      throw new KestrelError(`Checkpoint blob ${hash} is corrupted.`, {
        code: 'BAD_CHECKPOINT',
        hint: 'The file cannot be restored from this checkpoint.',
      });
    }
    return buf;
  }

  // Record a file modification for the current turn. Multiple edits to the
  // same file in one turn collapse into one action holding the original state.
  async record(session, { path: absPath, before = null, after, beforeMode = null }) {
    if (!this.enabled) return { recorded: false, reason: 'checkpoints are disabled' };
    if (before && before.length > MAX_CHECKPOINT_FILE_BYTES) {
      return { recorded: false, reason: 'original file is larger than 5 MB' };
    }
    if (!after) return { recorded: false, reason: 'no new content' };
    const beforeHash = before ? sha256(before) : null;
    if (before) await this._saveBlob(beforeHash, before);
    const afterHash = sha256(after);
    if (!Array.isArray(session.checkpoints)) session.checkpoints = [];
    if (!this.currentTurn) {
      this.currentTurn = {
        id: crypto.randomBytes(4).toString('hex'),
        createdAt: new Date().toISOString(),
        actions: [],
      };
      session.checkpoints.push(this.currentTurn);
    }
    const existing = this.currentTurn.actions.find((a) => a.path === absPath);
    if (existing) {
      existing.afterHash = afterHash;
    } else {
      this.currentTurn.actions.push({
        path: absPath,
        beforeExists: Boolean(before),
        beforeHash,
        afterHash,
        beforeMode: beforeMode === null || beforeMode === undefined ? null : beforeMode & 0o777,
      });
    }
    return { recorded: true };
  }

  hasUndo(session) {
    return Array.isArray(session.checkpoints) && session.checkpoints.some((c) => c.actions && c.actions.length > 0);
  }

  // Verify current files against the recorded after-hashes. Returns conflicts.
  async _checkConflicts(entry) {
    const conflicts = [];
    for (const action of entry.actions) {
      let cur = null;
      try {
        cur = await fsp.readFile(action.path);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          conflicts.push({ path: action.path, reason: err ? err.message : 'cannot read file' });
          continue;
        }
      }
      const curHash = cur ? sha256(cur) : null;
      if (curHash !== action.afterHash) {
        conflicts.push({
          path: action.path,
          reason: cur === null ? 'file was deleted or moved since Kestrel edited it' : 'file was modified since Kestrel edited it',
        });
      }
    }
    return conflicts;
  }

  async undoLast(session, { force = false } = {}) {
    if (!this.hasUndo(session)) {
      return { ok: false, reason: 'empty' };
    }
    const entry = session.checkpoints[session.checkpoints.length - 1];
    const conflicts = await this._checkConflicts(entry);
    if (conflicts.length > 0 && !force) {
      return { ok: false, reason: 'conflict', conflicts, entry };
    }
    const restored = [];
    for (const action of [...entry.actions].reverse()) {
      if (action.beforeExists) {
        let blob;
        try {
          blob = await this._readBlob(action.beforeHash);
        } catch (err) {
          return {
            ok: false,
            reason: 'missing-blob',
            message: `Could not read the saved original of ${action.path}: ${err.message}`,
            restored,
            entry,
          };
        }
        await writeProjectFile(action.path, blob, {
          mode: action.beforeMode === null || action.beforeMode === undefined ? null : action.beforeMode,
        });
        restored.push({ path: action.path, action: 'restored' });
      } else {
        try {
          await fsp.unlink(action.path);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            return {
              ok: false,
              reason: 'write-failed',
              message: `Could not remove ${action.path}: ${err.message}`,
              restored,
              entry,
            };
          }
        }
        restored.push({ path: action.path, action: 'deleted' });
      }
    }
    session.checkpoints.pop();
    return { ok: true, restored, entry };
  }
}
