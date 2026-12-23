import fsp from 'node:fs/promises';
import { resolveUserPath, displayPath, isInsideReal } from '../paths.js';
import { statOrNull, writeProjectFile, isBinaryBuffer, MAX_TEXT_FILE_BYTES } from './fs-util.js';
import { diffLines, formatDiffForPrompt } from '../util/diff.js';

function countLines(text) {
  if (!text) return 0;
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

export const writeFileTool = {
  name: 'write_file',
  mutating: true,
  description:
    'Create a new file or completely replace an existing text file. Parent directories are created automatically. Always requires user approval unless write_file is pre-approved in permissions.allow. Prefer edit_file for small changes to existing files. You will need to read a file before overwriting it if you want to preserve parts of it. Full filesystem access: paths may be absolute, workspace-relative, or start with ~.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (absolute, workspace-relative, or starting with ~).' },
      content: { type: 'string', description: 'Complete new contents of the file.' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  target(input) {
    return String((input && input.path) || '').replace(/\s+/g, ' ');
  },
  async prepare(input, ctx) {
    const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rawPath) throw new Error('path is required.');
    if (typeof input.content !== 'string') throw new Error('content must be a string.');
    const abs = resolveUserPath(rawPath, ctx.cwd);
    const target = displayPath(abs, ctx.cwd);
    const outside = !isInsideReal(abs, ctx.cwd);
    const afterBuf = Buffer.from(input.content, 'utf8');
    if (afterBuf.length > MAX_TEXT_FILE_BYTES) {
      throw new Error(`Content is too large to write (${afterBuf.length} bytes; limit ${MAX_TEXT_FILE_BYTES}).`);
    }
    const st = await statOrNull(abs);
    if (st && st.isDirectory()) throw new Error(`"${abs}" is a directory, not a file.`);
    let beforeBuf = null;
    let beforeMode = null;
    let beforeText = null;
    let beforeBinary = false;
    if (st) {
      if (st.size > MAX_TEXT_FILE_BYTES) {
        throw new Error(`Existing file is too large to overwrite safely (${st.size} bytes; limit ${MAX_TEXT_FILE_BYTES}).`);
      }
      beforeBuf = await fsp.readFile(abs);
      beforeMode = st.mode;
      beforeBinary = isBinaryBuffer(beforeBuf);
      if (!beforeBinary) {
        try {
          beforeText = new TextDecoder('utf-8', { fatal: true }).decode(beforeBuf);
          if (beforeText.charCodeAt(0) === 0xfeff) beforeText = beforeText.slice(1);
        } catch {
          beforeBinary = true;
        }
      }
    }
    const newLines = countLines(input.content);
    let added;
    let removed;
    let diff = null;
    if (beforeBuf && beforeText !== null) {
      diff = diffLines(beforeText, input.content);
      added = diff.added;
      removed = diff.removed;
    } else {
      added = newLines;
      removed = 0;
    }
    const approvalLines = [];
    approvalLines.push(`write_file wants to ${st ? 'overwrite' : 'create'}:`);
    approvalLines.push(`  ${abs}`);
    if (beforeBuf) {
      if (beforeBinary) approvalLines.push('  (existing binary file; replacing with UTF-8 text)');
      else approvalLines.push(`  +${added} −${removed} lines`);
      if (diff) {
        approvalLines.push('');
        approvalLines.push(...formatDiffForPrompt(diff.ops, { context: 1, maxLines: 8 }));
      }
    } else {
      approvalLines.push(`  new file · ${newLines} line${newLines === 1 ? '' : 's'} · ${afterBuf.length} bytes`);
      const preview = input.content.split('\n').slice(0, 4);
      if (preview.length > 0) {
        approvalLines.push('');
        for (const l of preview) approvalLines.push(`+ ${l.length > 140 ? l.slice(0, 139) + '…' : l}`);
        if (input.content.split('\n').length > preview.length) approvalLines.push('  …');
      }
    }
    return {
      policy: 'mutate',
      mutating: true,
      display: { target },
      approval: {
        kind: 'mutate',
        title: outside ? 'Write a file outside the workspace' : st ? 'Overwrite a file' : 'Create a file',
        lines: approvalLines,
      },
      async execute() {
        await writeProjectFile(abs, afterBuf, { preserveModeFrom: beforeMode });
        let checkpoint = { recorded: false, reason: 'checkpoints disabled' };
        if (ctx.recordChange) {
          checkpoint = await ctx.recordChange({ path: abs, before: beforeBuf, after: afterBuf });
        }
        const meta = beforeBuf
          ? `+${added} −${removed}${st ? ' · overwritten' : ''}`
          : `+${newLines} line${newLines === 1 ? '' : 's'} · new file`;
        const lines = [];
        if (!checkpoint.recorded && ctx.checkpointsEnabled) {
          lines.push({ text: `not checkpointed${checkpoint.reason ? ` (${checkpoint.reason})` : ''}`, tone: 'dim' });
        }
        return {
          output: beforeBuf
            ? `Overwrote ${target} (${newLines} lines, ${afterBuf.length} bytes; +${added} −${removed}).`
            : `Created ${target} (${newLines} lines, ${afterBuf.length} bytes).`,
          display: { meta, lines },
        };
      },
    };
  },
};
