import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveUserPath, displayPath } from '../paths.js';
import { walkFiles, matchesGlob } from './walk.js';
import { pathPolicy } from './read.js';
import { isBinaryBuffer } from './fs-util.js';

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncateText(s, max = 300) {
  const str = String(s).replace(/\r$/, '');
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

export const grepTool = {
  name: 'grep',
  mutating: false,
  description:
    'Search file contents with a JavaScript regular expression. Returns matching lines as "path:line: text" (plus optional context lines). Skips binary files, files over 2 MB, dependency/build folders, and hidden files by default. Use include glob (e.g. "*.ts" or "src/**/*.tsx") to narrow results. Full filesystem access: paths may be absolute, workspace-relative, or start with ~; paths outside the workspace ask the user first.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for (or literal text when literal=true).' },
      path: { type: 'string', description: 'File or directory to search. Default "." (workspace root).' },
      include: { type: 'string', description: 'Optional glob filter for file paths, e.g. "*.js" or "src/**/*.ts".' },
      ignoreCase: { type: 'boolean', description: 'Case-insensitive search. Default false.' },
      literal: { type: 'boolean', description: 'Treat pattern as literal text instead of a regex. Default false.' },
      context: { type: 'integer', minimum: 0, maximum: 3, description: 'Lines of context before and after each match. Default 0.' },
      includeHidden: { type: 'boolean', description: 'Search hidden files and folders. Default false.' },
      includeIgnored: { type: 'boolean', description: 'Search normally ignored folders such as node_modules. Default false.' },
      maxResults: { type: 'integer', minimum: 1, maximum: 300, description: 'Maximum matching lines to return. Default 50.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  target(input) {
    const pat = String((input && input.pattern) || '').replace(/\s+/g, ' ');
    const where = String((input && input.path) || '.').replace(/\s+/g, ' ');
    return `"${pat.length > 36 ? pat.slice(0, 35) + '…' : pat}" in ${where}`;
  },
  async prepare(input, ctx) {
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    if (!pattern) throw new Error('pattern is required.');
    const literal = Boolean(input.literal);
    const ignoreCase = Boolean(input.ignoreCase);
    const context = input.context === undefined ? 0 : Number(input.context);
    if (!Number.isInteger(context) || context < 0 || context > 3) throw new Error('context must be an integer from 0 to 3.');
    const maxResults = input.maxResults === undefined ? 50 : Number(input.maxResults);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 300) {
      throw new Error('maxResults must be an integer from 1 to 300.');
    }
    let regex;
    try {
      regex = new RegExp(literal ? escapeRegex(pattern) : pattern, ignoreCase ? 'i' : '');
    } catch (err) {
      throw new Error(`Invalid regular expression: ${err.message}`);
    }
    const rawPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '.';
    const include = typeof input.include === 'string' ? input.include.trim() : '';
    const includeHidden = Boolean(input.includeHidden);
    const includeIgnored = Boolean(input.includeIgnored);
    const abs = resolveUserPath(rawPath, ctx.cwd);
    const policy = pathPolicy(abs, ctx.cwd);
    const target = displayPath(abs, ctx.cwd);
    const displayTarget = `"${pattern.length > 36 ? pattern.slice(0, 35) + '…' : pattern}" in ${target}`;
    return {
      policy,
      mutating: false,
      display: { target: displayTarget },
      approval:
        policy === 'outside'
          ? { kind: 'outside', title: 'Search outside the workspace', lines: ['grep wants to search:', `  ${abs}`] }
          : null,
      async execute({ signal } = {}) {
        const st = await fsp.stat(abs);
        let targets = [];
        if (st.isFile()) {
          targets = [{ abs, rel: path.basename(abs), show: target }];
        } else if (st.isDirectory()) {
          const walked = await walkFiles(abs, {
            includeHidden,
            includeIgnored,
            maxFiles: 20000,
            signal,
          });
          targets = walked.files
            .filter((rel) => (include ? matchesGlob(rel, include) : true))
            .map((rel) => ({ abs: path.join(abs, rel), rel, show: displayPath(path.join(abs, rel), ctx.cwd) }));
        } else {
          throw new Error(`Not a file or directory: ${abs}`);
        }

        let matchCount = 0;
        let limited = false;
        const outputLines = [];
        const preview = [];
        for (const t of targets) {
          if (signal && signal.aborted) break;
          if (matchCount >= maxResults) {
            limited = true;
            break;
          }
          let fileStat;
          try {
            fileStat = await fsp.stat(t.abs);
          } catch {
            continue;
          }
          if (!fileStat.isFile() || fileStat.size > 2 * 1024 * 1024) continue;
          let buf;
          try {
            buf = await fsp.readFile(t.abs);
          } catch {
            continue;
          }
          if (isBinaryBuffer(buf)) continue;
          let content;
          try {
            content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
          } catch {
            continue;
          }
          if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
          const lines = content.split(/\r?\n/);
          // Map line -> last regex index to avoid re-testing every context line.
          const hits = [];
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) hits.push(i);
          }
          if (hits.length === 0) continue;
          const hitSet = new Set(hits);
          const remaining = maxResults - matchCount;
          const chosen = hits.slice(0, remaining);
          if (hits.length > chosen.length) limited = true;
          matchCount += chosen.length;
          // Merge context windows around chosen hits so each line prints once.
          const ranges = [];
          for (const h of chosen) {
            const start = Math.max(0, h - context);
            const end = Math.min(lines.length - 1, h + context);
            const last = ranges[ranges.length - 1];
            if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
            else ranges.push({ start, end });
          }
          for (const range of ranges) {
            for (let ln = range.start; ln <= range.end; ln++) {
              const isMatch = hitSet.has(ln) && chosen.includes(ln);
              const text = truncateText(lines[ln]);
              if (isMatch) {
                outputLines.push(`${t.show}:${ln + 1}: ${text}`);
                if (preview.length < 6) preview.push({ text: `${t.show}:${ln + 1}: ${text}`, tone: 'dim' });
              } else {
                outputLines.push(`${t.show}-${ln + 1}- ${text}`);
              }
            }
          }
        }
        if (matchCount === 0) {
          return {
            output: `No matches for /${pattern}/ in ${target}.`,
            display: { meta: 'no matches', lines: [] },
          };
        }
        let output = outputLines.join('\n');
        if (limited) output += `\n\n… stopped at ${matchCount} matching lines (limit ${maxResults}); narrow the search with include, path, or a stricter pattern.`;
        const meta = `${matchCount} match${matchCount === 1 ? '' : 'es'}${limited ? ' (limited)' : ''}`;
        return { output, display: { meta, lines: preview } };
      },
    };
  },
};
