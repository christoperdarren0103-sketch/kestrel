import { resolveUserPath, displayPath, isInsideReal } from '../paths.js';
import { readTextFile, writeProjectFile, normalizeToLf, restoreLineEndings } from './fs-util.js';
import { diffLines, formatDiffForPrompt, previewDiff } from '../util/diff.js';

function displayPreview(ops) {
  const preview = previewDiff(ops, { context: 1, maxLines: 12 });
  return preview.map((op) => {
    if (op.type === 'gap') return { text: '  …', tone: 'dim' };
    if (op.type === 'add') return { text: `+ ${op.text}`, tone: 'diff-add' };
    if (op.type === 'del') return { text: `- ${op.text}`, tone: 'diff-del' };
    return { text: `  ${op.text}`, tone: 'dim' };
  });
}

export const editFileTool = {
  name: 'edit_file',
  mutating: true,
  description:
    'Replace an exact string in an existing text file. oldString must match the file exactly, including whitespace and indentation, and must be unique unless replaceAll is true. Read the file first with read_file. CRLF line endings and BOMs are handled automatically. Always requires user approval unless edit_file is pre-approved. Full filesystem access: paths may be absolute, workspace-relative, or start with ~.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (absolute, workspace-relative, or starting with ~).' },
      oldString: { type: 'string', description: 'Exact text to replace (must exist in the file; include enough context to be unique).' },
      newString: { type: 'string', description: 'Replacement text. Use an empty string to delete the matched text.' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match. Default false.' },
    },
    required: ['path', 'oldString', 'newString'],
    additionalProperties: false,
  },
  target(input) {
    return String((input && input.path) || '').replace(/\s+/g, ' ');
  },
  async prepare(input, ctx) {
    const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rawPath) throw new Error('path is required.');
    if (typeof input.oldString !== 'string') throw new Error('oldString must be a string.');
    if (typeof input.newString !== 'string') throw new Error('newString must be a string.');
    if (!input.oldString) throw new Error('oldString must not be empty. Use write_file to create or replace a whole file.');
    if (input.oldString === input.newString) throw new Error('oldString and newString are identical; nothing to change.');
    const replaceAll = Boolean(input.replaceAll);
    const abs = resolveUserPath(rawPath, ctx.cwd);
    const target = displayPath(abs, ctx.cwd);
    const outside = !isInsideReal(abs, ctx.cwd);

    let file;
    try {
      file = await readTextFile(abs);
    } catch (err) {
      if (err && err.code === 'ENOENT') throw new Error(`File not found: ${abs}. Use write_file to create a new file.`);
      throw err;
    }
    if (!file.exists) throw new Error(`File not found: ${abs}. Use write_file to create a new file.`);

    const lf = normalizeToLf(file.text);
    const oldLf = normalizeToLf(input.oldString);
    const newLf = normalizeToLf(input.newString);
    if (!lf.includes(oldLf)) {
      throw new Error(
        `oldString was not found in ${target}. Read the file again and match the exact text, including whitespace and indentation.`,
      );
    }
    // Count non-overlapping occurrences.
    let count = 0;
    let firstIndex = -1;
    let from = 0;
    while (true) {
      const idx = lf.indexOf(oldLf, from);
      if (idx === -1) break;
      if (firstIndex === -1) firstIndex = idx;
      count += 1;
      from = idx + oldLf.length;
    }
    if (count > 1 && !replaceAll) {
      const lineNo = lf.slice(0, firstIndex).split('\n').length;
      throw new Error(
        `oldString matches ${count} locations in ${target} (first at line ${lineNo}). Add more surrounding context to make it unique, or set replaceAll=true to replace every occurrence.`,
      );
    }
    const replacements = replaceAll ? count : 1;
    const updatedLf = replaceAll ? lf.split(oldLf).join(newLf) : lf.slice(0, firstIndex) + newLf + lf.slice(firstIndex + oldLf.length);
    const crlf = /\r\n/.test(file.text);
    const updatedText = (file.hasBom ? '\uFEFF' : '') + restoreLineEndings(updatedLf, crlf);
    const afterBuf = Buffer.from(updatedText, 'utf8');
    const diff = diffLines(lf, updatedLf);
    const approvalLines = [
      `edit_file wants to ${outside ? 'change a file outside the workspace' : 'edit'}:`,
      `  ${abs}`,
      `  ${replacements} replacement${replacements === 1 ? '' : 's'} · +${diff.added} −${diff.removed} lines`,
      '',
      ...formatDiffForPrompt(diff.ops, { context: 1, maxLines: 10 }),
    ];

    return {
      policy: 'mutate',
      mutating: true,
      display: { target },
      approval: {
        kind: 'mutate',
        title: outside ? 'Edit a file outside the workspace' : 'Edit a file',
        lines: approvalLines,
      },
      async execute() {
        await writeProjectFile(abs, afterBuf, { preserveModeFrom: file.mode });
        let checkpoint = { recorded: false, reason: 'checkpoints disabled' };
        if (ctx.recordChange) {
          checkpoint = await ctx.recordChange({ path: abs, before: file.buffer, after: afterBuf });
        }
        const lines = displayPreview(diff.ops);
        if (!checkpoint.recorded && ctx.checkpointsEnabled) {
          lines.push({ text: `not checkpointed${checkpoint.reason ? ` (${checkpoint.reason})` : ''}`, tone: 'dim' });
        }
        return {
          output: `Edited ${target}: ${replacements} replacement${replacements === 1 ? '' : 's'} (+${diff.added} −${diff.removed} lines).`,
          display: { meta: `+${diff.added} −${diff.removed}`, lines },
        };
      },
    };
  },
};
