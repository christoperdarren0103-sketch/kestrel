import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { grepTool } from '../src/tools/search.js';
import { writeFileTool } from '../src/tools/write.js';
import { editFileTool } from '../src/tools/edit.js';
import { runCommandTool } from '../src/tools/shell.js';
import { MAX_TEXT_FILE_BYTES } from '../src/tools/fs-util.js';
import { withWorkspace } from '../scripts/test-helpers.js';

function mockCtx(cwd, overrides = {}) {
  return {
    cwd,
    recordChange: async () => ({ recorded: true }),
    checkpointsEnabled: true,
    settings: { commandTimeoutMs: 120000, ...overrides },
  };
}

test('grep searches with regex, literal, ignoreCase, context, include, hidden, ignored, and maxResults', async () => {
  await withWorkspace(async ({ work }) => {
    await fsp.mkdir(path.join(work, 'src'));
    await fsp.mkdir(path.join(work, 'node_modules', 'pkg'), { recursive: true });
    await fsp.mkdir(path.join(work, '.git'));
    await fsp.mkdir(path.join(work, '.hidden'));
    await fsp.writeFile(path.join(work, 'src', 'main.ts'), 'import foo from "bar";\nexport const x = 1;\nfoo();\n');
    await fsp.writeFile(path.join(work, 'src', 'util.js'), 'function foo() { return 42; }\n');
    await fsp.writeFile(path.join(work, 'README.md'), '# Project\nThis uses foo.\n');
    await fsp.writeFile(path.join(work, 'node_modules', 'pkg', 'index.js'), 'foo = "x";\n');
    await fsp.writeFile(path.join(work, '.git', 'config'), '[core]\n');
    await fsp.writeFile(path.join(work, '.hidden', 'secret.txt'), 'foo in hidden\n');

    const ctx = mockCtx(work);
    const prep = await grepTool.prepare({ pattern: 'foo', path: '.' }, ctx);
    const result = await prep.execute();
    assert.ok(result.output.includes('src/main.ts:1: import foo from "bar"'));
    assert.ok(result.output.includes('src/main.ts:3: foo()'));
    assert.ok(result.output.includes('src/util.js:1: function foo()'));
    assert.ok(result.output.includes('README.md:2: This uses foo.'));
    assert.ok(!result.output.includes('node_modules'));
    assert.ok(!result.output.includes('.git'));
    assert.ok(!result.output.includes('.hidden'));
    assert.ok(result.display.lines.length > 0);

    // Literal search
    const literalPrep = await grepTool.prepare({ pattern: 'foo()', literal: true }, ctx);
    const literalResult = await literalPrep.execute();
    assert.ok(literalResult.output.includes('src/main.ts:3: foo()'));
    assert.ok(!literalResult.output.includes('import foo from'));

    // Ignore case
    const casePrep = await grepTool.prepare({ pattern: 'FOO', ignoreCase: true }, ctx);
    const caseResult = await casePrep.execute();
    assert.ok(caseResult.output.includes('src/main.ts'));
    assert.ok(caseResult.output.includes('README.md'));

    // Context lines
    const contextPrep = await grepTool.prepare({ pattern: 'foo', context: 1 }, ctx);
    const contextResult = await contextPrep.execute();
    assert.ok(contextResult.output.includes('src/main.ts-2- export const x = 1'));
    assert.ok(contextResult.output.includes('src/main.ts-4-'));

    // Include glob
    const includePrep = await grepTool.prepare({ pattern: 'foo', include: '*.ts' }, ctx);
    const includeResult = await includePrep.execute();
    assert.ok(includeResult.output.includes('src/main.ts'));
    assert.ok(!includeResult.output.includes('src/util.js'));
    assert.ok(!includeResult.output.includes('README.md'));

    // Include hidden and ignored
    const allPrep = await grepTool.prepare({ pattern: 'foo', includeHidden: true, includeIgnored: true }, ctx);
    const allResult = await allPrep.execute();
    assert.ok(allResult.output.includes('node_modules'));
    assert.ok(allResult.output.includes('.hidden'));

    // MaxResults limits output
    const limitedPrep = await grepTool.prepare({ pattern: 'foo', maxResults: 2 }, ctx);
    const limitedResult = await limitedPrep.execute();
    assert.ok(limitedResult.output.includes('stopped at 2 matching lines'));

    // Single file target
    const filePrep = await grepTool.prepare({ pattern: 'foo', path: 'src/main.ts' }, ctx);
    const fileResult = await filePrep.execute();
    assert.ok(fileResult.output.includes('src/main.ts'));
    assert.equal(fileResult.display.meta, '2 matches');

    // No matches
    const nonePrep = await grepTool.prepare({ pattern: 'zzzzznope' }, ctx);
    const noneResult = await nonePrep.execute();
    assert.ok(noneResult.output.includes('No matches for /zzzzznope/'));
    assert.equal(noneResult.display.meta, 'no matches');

    // Binary file is skipped
    const bin = path.join(work, 'bin.dat');
    await fsp.writeFile(bin, Buffer.from([0x00, 0x01, 0x02]));
    const binPrep = await grepTool.prepare({ pattern: '.' }, ctx);
    await binPrep.execute(); // Should not throw

    // File too large is skipped
    const large = path.join(work, 'big.txt');
    await fsp.writeFile(large, 'x'.repeat(3 * 1024 * 1024));
    const largePrep = await grepTool.prepare({ pattern: 'x' }, ctx);
    await largePrep.execute(); // Should not throw

    // Validation
    await assert.rejects(
      () => grepTool.prepare({ pattern: '' }, ctx),
      /pattern is required/,
    );
    await assert.rejects(
      () => grepTool.prepare({ pattern: 'foo', context: -1 }, ctx),
      /context must be an integer from 0 to 3/,
    );
    await assert.rejects(
      () => grepTool.prepare({ pattern: 'foo', maxResults: 0 }, ctx),
      /maxResults must be an integer from 1 to 300/,
    );
    await assert.rejects(
      () => grepTool.prepare({ pattern: '[invalid' }, ctx),
      /Invalid regular expression/,
    );

    // Outside workspace
    const outsideDir = path.join(os.tmpdir(), 'kestrel-grep-outside');
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDir, 'outside.txt'), 'foo bar');
    try {
      const outsidePrep = await grepTool.prepare({ pattern: 'foo', path: outsideDir }, ctx);
      assert.equal(outsidePrep.policy, 'outside');
      assert.equal(outsidePrep.approval.kind, 'outside');
    } finally {
      await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test('write_file creates, overwrites, shows diff, handles binary, size limits, and outside paths', async () => {
  await withWorkspace(async ({ work }) => {
    const ctx = mockCtx(work);
    const newFile = path.join(work, 'new.txt');
    const prep = await writeFileTool.prepare({ path: 'new.txt', content: 'hello\nworld\n' }, ctx);
    assert.equal(prep.policy, 'mutate');
    assert.equal(prep.approval.kind, 'mutate');
    assert.ok(prep.approval.lines.some((l) => l.includes('new file')));
    const result = await prep.execute();
    assert.ok(result.output.includes('Created new.txt'));
    assert.equal(result.display.meta, '+2 lines · new file');
    assert.equal(await fsp.readFile(newFile, 'utf8'), 'hello\nworld\n');

    // Overwrite existing
    const overwritePrep = await writeFileTool.prepare({ path: 'new.txt', content: 'hello\nworld\nchanged\n' }, ctx);
    const overwriteResult = await overwritePrep.execute();
    assert.ok(overwriteResult.output.includes('Overwrote new.txt'));
    assert.ok(overwriteResult.display.meta.startsWith('+'));
    const lines = await fsp.readFile(newFile, 'utf8');
    assert.ok(lines.includes('changed'));

    // Binary existing file
    const binFile = path.join(work, 'bin.dat');
    // Include a null byte so isBinaryBuffer detects it
    await fsp.writeFile(binFile, Buffer.from([0x01, 0x00, 0x02]));
    const binPrep = await writeFileTool.prepare({ path: 'bin.dat', content: 'now text' }, ctx);
    assert.ok(binPrep.approval.lines.some((l) => l.includes('existing binary file')));
    const binResult = await binPrep.execute();
    assert.ok(binResult.output.includes('Overwrote'));
    assert.equal(await fsp.readFile(binFile, 'utf8'), 'now text');

    // Content too large
    await assert.rejects(
      () => writeFileTool.prepare({ path: 'big.txt', content: 'x'.repeat(MAX_TEXT_FILE_BYTES + 1) }, ctx),
      /Content is too large to write/,
    );

    // Existing file too large
    const largeExisting = path.join(work, 'large.txt');
    await fsp.writeFile(largeExisting, 'x'.repeat(MAX_TEXT_FILE_BYTES + 1));
    await assert.rejects(
      () => writeFileTool.prepare({ path: 'large.txt', content: 'small' }, ctx),
      /Existing file is too large to overwrite/,
    );

    // Directory target
    const dir = path.join(work, 'adir');
    await fsp.mkdir(dir);
    await assert.rejects(
      () => writeFileTool.prepare({ path: 'adir', content: 'x' }, ctx),
      /is a directory/,
    );

    // Outside workspace
    const outsideFile = path.join(os.tmpdir(), 'kestrel-write-outside.txt');
    try {
      const outsidePrep = await writeFileTool.prepare({ path: outsideFile, content: 'outside' }, ctx);
      assert.equal(outsidePrep.approval.title, 'Write a file outside the workspace');
      const outsideResult = await outsidePrep.execute();
      assert.ok(outsideResult.output.includes('Created'));
      assert.ok(outsideResult.output.includes(outsideFile));
    } finally {
      await fsp.unlink(outsideFile).catch(() => {});
    }

    // Validation
    await assert.rejects(
      () => writeFileTool.prepare({ path: '', content: 'x' }, ctx),
      /path is required/,
    );
    await assert.rejects(
      () => writeFileTool.prepare({ path: 'x', content: 123 }, ctx),
      /content must be a string/,
    );
  });
});

test('edit_file replaces unique, multiple with replaceAll, handles CRLF, BOM, missing, identical, and outside', async () => {
  await withWorkspace(async ({ work }) => {
    const file = path.join(work, 'sample.txt');
    await fsp.writeFile(file, 'line one\nline two\nline three\n');

    const ctx = mockCtx(work);
    const prep = await editFileTool.prepare({ path: 'sample.txt', oldString: 'line two', newString: 'line TWO' }, ctx);
    assert.equal(prep.policy, 'mutate');
    assert.ok(prep.approval.lines.some((l) => l.includes('+1 −1 lines')));
    const result = await prep.execute();
    assert.ok(result.output.includes('Edited sample.txt'));
    assert.ok(result.display.meta.startsWith('+'));
    assert.equal(await fsp.readFile(file, 'utf8'), 'line one\nline TWO\nline three\n');

    // ReplaceAll with multiple matches
    await fsp.writeFile(file, 'foo\nfoo\nfoo\n');
    const allPrep = await editFileTool.prepare({ path: 'sample.txt', oldString: 'foo', newString: 'bar', replaceAll: true }, ctx);
    const allResult = await allPrep.execute();
    assert.ok(allResult.output.includes('3 replacements'));
    assert.equal(await fsp.readFile(file, 'utf8'), 'bar\nbar\nbar\n');

    // Multiple matches without replaceAll fails
    await fsp.writeFile(file, 'foo\nfoo\n');
    await assert.rejects(
      () => editFileTool.prepare({ path: 'sample.txt', oldString: 'foo', newString: 'bar' }, ctx),
      /matches 2 locations/,
    );

    // CRLF preserved
    await fsp.writeFile(file, 'a\r\nb\r\nc\r\n');
    const crlfPrep = await editFileTool.prepare({ path: 'sample.txt', oldString: 'b', newString: 'B' }, ctx);
    const crlfResult = await crlfPrep.execute();
    assert.equal(await fsp.readFile(file, 'utf8'), 'a\r\nB\r\nc\r\n');

    // BOM preserved
    await fsp.writeFile(file, '\uFEFFa\nb\nc\n');
    const bomPrep = await editFileTool.prepare({ path: 'sample.txt', oldString: 'b', newString: 'B' }, ctx);
    const bomResult = await bomPrep.execute();
    const bomText = await fsp.readFile(file, 'utf8');
    assert.equal(bomText.charCodeAt(0), 0xFEFF);
    assert.ok(bomText.includes('B'));

    // Not found
    await assert.rejects(
      () => editFileTool.prepare({ path: 'sample.txt', oldString: 'missing', newString: 'x' }, ctx),
      /oldString was not found/,
    );

    // Identical old/new
    await assert.rejects(
      () => editFileTool.prepare({ path: 'sample.txt', oldString: 'a', newString: 'a' }, ctx),
      /identical/,
    );

    // Empty oldString
    await assert.rejects(
      () => editFileTool.prepare({ path: 'sample.txt', oldString: '', newString: 'x' }, ctx),
      /oldString must not be empty/,
    );

    // Missing file
    await assert.rejects(
      () => editFileTool.prepare({ path: 'missing.txt', oldString: 'x', newString: 'y' }, ctx),
      /File not found/,
    );

    // Directory target
    const dir = path.join(work, 'adir');
    await fsp.mkdir(dir);
    await assert.rejects(
      () => editFileTool.prepare({ path: 'adir', oldString: 'x', newString: 'y' }, ctx),
      /is a directory/,
    );

    // Outside workspace
    const outsideFile = path.join(os.tmpdir(), 'kestrel-edit-outside.txt');
    await fsp.writeFile(outsideFile, 'outside content');
    try {
      const outsidePrep = await editFileTool.prepare({ path: outsideFile, oldString: 'outside', newString: 'inside' }, ctx);
      assert.equal(outsidePrep.approval.title, 'Edit a file outside the workspace');
    } finally {
      await fsp.unlink(outsideFile).catch(() => {});
    }

    // Validation
    await assert.rejects(
      () => editFileTool.prepare({ path: 'x', oldString: 'a' }, ctx),
      /newString must be a string/,
    );
    // replaceAll is coerced to boolean, so 'yes' becomes true - no validation error
    const coercedPrep = await editFileTool.prepare({ path: 'sample.txt', oldString: 'a', newString: 'b', replaceAll: 'yes' }, ctx);
    const coercedResult = await coercedPrep.execute();
    assert.ok(coercedResult.output.includes('Edited'));
  });
});
