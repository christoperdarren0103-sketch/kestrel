import fsp from 'node:fs/promises';
import { resolveUserPath, displayPath, isInsideReal } from '../paths.js';
import { readTextFile } from './fs-util.js';
import { walkFiles, matchesGlob } from './walk.js';

export function pathPolicy(absPath, cwd) {
  return isInsideReal(absPath, cwd) ? 'auto' : 'outside';
}

function textLines(text) {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export const readFileTool = {
  name: 'read_file',
  mutating: false,
  description:
    'Read a UTF-8 text file. You have full filesystem access: paths may be absolute, relative to the workspace, or start with ~. Reads inside the workspace are automatic; reads outside it ask the user first. Returns numbered lines (line numbers are for your reference; never include them in edits). Use offset (1-based starting line) and limit to page through large files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path (absolute, workspace-relative, or starting with ~).' },
      offset: { type: 'integer', minimum: 1, description: '1-based line number to start reading from. Default 1.' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum number of lines to return. Default 400.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  target(input) {
    return String((input && input.path) || '').replace(/\s+/g, ' ');
  },
  async prepare(input, ctx) {
    const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
    if (!rawPath) throw new Error('path is required.');
    const offset = input.offset === undefined ? 1 : Number(input.offset);
    const limit = input.limit === undefined ? 400 : Number(input.limit);
    if (!Number.isInteger(offset) || offset < 1) throw new Error('offset must be an integer >= 1.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw new Error('limit must be an integer from 1 to 2000.');
    const abs = resolveUserPath(rawPath, ctx.cwd);
    const policy = pathPolicy(abs, ctx.cwd);
    const target = displayPath(abs, ctx.cwd);
    return {
      policy,
      mutating: false,
      display: { target },
      approval:
        policy === 'outside'
          ? {
              kind: 'outside',
              title: 'Read outside the workspace',
              lines: ['read_file wants to read:', `  ${abs}`],
            }
          : null,
      async execute() {
        const file = await readTextFile(abs);
        if (!file.exists) throw new Error(`File not found: ${abs}`);
        const lines = textLines(file.text);
        if (lines.length === 0) {
          return {
            output: `(empty file: ${target})`,
            display: { meta: 'empty', lines: [] },
          };
        }
        const start = Math.min(offset, lines.length + 1);
        const end = Math.min(lines.length, start + limit - 1);
        const slice = start <= lines.length ? lines.slice(start - 1, end) : [];
        const numbered = slice
          .map((line, i) => `${String(start + i).padStart(6, ' ')}→${line}`)
          .join('\n');
        let output = numbered || `(no lines in range; file has ${lines.length} lines)`;
        if (end < lines.length) {
          output += `\n\n… (showing lines ${start}–${end} of ${lines.length}; call read_file with offset=${end + 1} to continue)`;
        }
        const meta =
          start <= lines.length
            ? `${start}–${end} of ${lines.length} line${lines.length === 1 ? '' : 's'}`
            : `past end (${lines.length} lines)`;
        return { output, display: { meta, lines: [] } };
      },
    };
  },
};

export const listFilesTool = {
  name: 'list_files',
  mutating: false,
  description:
    'List files under a directory, recursively. Skips dependency/build folders (node_modules, .git, dist, ...) and hidden files by default. Supports glob patterns such as "**/*.ts", "src/**/*.{js,jsx}", or "*.json". Full filesystem access: path may be absolute, workspace-relative, or start with ~; paths outside the workspace ask the user first.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory or file to inspect. Default "." (workspace root).' },
      pattern: { type: 'string', description: 'Optional glob filter. Without a slash, matches basenames at any depth.' },
      includeHidden: { type: 'boolean', description: 'Include dotfiles and dot-directories. Default false.' },
      includeIgnored: { type: 'boolean', description: 'Include normally ignored folders like node_modules and .git. Default false.' },
      maxResults: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum files to return. Default 200.' },
    },
    additionalProperties: false,
  },
  target(input) {
    return String((input && input.path) || '.').replace(/\s+/g, ' ');
  },
  async prepare(input, ctx) {
    const rawPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '.';
    const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : '';
    const includeHidden = Boolean(input.includeHidden);
    const includeIgnored = Boolean(input.includeIgnored);
    const maxResults = input.maxResults === undefined ? 200 : Number(input.maxResults);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
      throw new Error('maxResults must be an integer from 1 to 1000.');
    }
    const abs = resolveUserPath(rawPath, ctx.cwd);
    const policy = pathPolicy(abs, ctx.cwd);
    const target = displayPath(abs, ctx.cwd);
    return {
      policy,
      mutating: false,
      display: { target },
      approval:
        policy === 'outside'
          ? { kind: 'outside', title: 'List files outside the workspace', lines: ['list_files wants to open:', `  ${abs}`] }
          : null,
      async execute({ signal } = {}) {
        const st = await fsp.stat(abs);
        let entries = [];
        let truncated = false;
        if (st.isFile()) {
          entries = [target];
        } else if (st.isDirectory()) {
          const walked = await walkFiles(abs, {
            includeHidden,
            includeIgnored,
            maxFiles: 10000,
            signal,
          });
          truncated = walked.truncated;
          entries = walked.files
            .filter((rel) => (pattern ? matchesGlob(rel, pattern) : true))
            .map((rel) => displayPath(resolveUserPath(rel, abs), ctx.cwd));
        } else {
          throw new Error(`Not a file or directory: ${abs}`);
        }
        const total = entries.length;
        const shown = entries.slice(0, maxResults);
        if (total === 0) {
          return {
            output: pattern ? `No files match "${pattern}" under ${target}.` : `No files found under ${target}.`,
            display: { meta: 'no files', lines: [] },
          };
        }
        let output = shown.join('\n');
        output += `\n\n(${total} file${total === 1 ? '' : 's'}${truncated || total > shown.length ? `, showing first ${shown.length}` : ''})`;
        const preview = shown.slice(0, 8).map((p) => ({ text: p, tone: 'dim' }));
        if (shown.length > 8) preview.push({ text: `… +${shown.length - 8} more`, tone: 'dim' });
        return {
          output,
          display: {
            meta: `${total} file${total === 1 ? '' : 's'}${truncated || total > shown.length ? ' (limited)' : ''}`,
            lines: preview,
          },
        };
      },
    };
  },
};

export { pathPolicy as policyForPath };
