import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileTool, listFilesTool } from '../src/tools/read.js';
import { withWorkspace, makeTempDir, removeDir, makeSettings } from '../scripts/test-helpers.js';

function mockCtx(cwd, overrides = {}) {
  return {
    cwd,
    recordChange: async () => ({ recorded: true }),
    checkpointsEnabled: true,
    settings: { commandTimeoutMs: 120000, ...overrides },
  };
}

test('read_file reads a file with paging, handles missing files, empty files, and outside paths', async () => {
  await withWorkspace(async ({ work }) => {
    const file = path.join(work, 'sample.txt');
    await fsp.writeFile(file, 'line 1\nline 2\nline 3\nline 4\nline 5\n');

    const ctx = mockCtx(work);
    const prep = await readFileTool.prepare({ path: 'sample.txt', offset: 2, limit: 2 }, ctx);
    const result = await prep.execute();
    assert.ok(result.output.includes('2→line 2'));
    assert.ok(result.output.includes('3→line 3'));
    assert.ok(result.output.includes('showing lines 2–3 of 5'));
    assert.ok(result.output.includes('offset=4'));
    assert.equal(result.display.meta, '2–3 of 5 lines');

    // Read entire file with defaults
    const full = await readFileTool.prepare({ path: 'sample.txt' }, ctx);
    const fullResult = await full.execute();
    assert.ok(fullResult.output.includes('1→line 1'));
    assert.ok(fullResult.output.includes('5→line 5'));
    assert.ok(!fullResult.output.includes('… (showing'));

    // Empty file
    const empty = path.join(work, 'empty.txt');
    await fsp.writeFile(empty, '');
    const emptyPrep = await readFileTool.prepare({ path: 'empty.txt' }, ctx);
    const emptyResult = await emptyPrep.execute();
    assert.equal(emptyResult.output, '(empty file: empty.txt)');
    assert.equal(emptyResult.display.meta, 'empty');

    // Missing file
    const missingPrep = await readFileTool.prepare({ path: 'missing.txt' }, ctx);
    await assert.rejects(
      () => missingPrep.execute(),
      (err) => /File not found/.test(err.message),
    );

    // Binary file
    const binary = path.join(work, 'bin.dat');
    await fsp.writeFile(binary, Buffer.from([0x00, 0x01, 0x02]));
    const binPrep = await readFileTool.prepare({ path: 'bin.dat' }, ctx);
    await assert.rejects(
      () => binPrep.execute(),
      (err) => /appears to be binary/.test(err.message),
    );

    // Directory instead of file
    const dir = path.join(work, 'adir');
    await fsp.mkdir(dir);
    const dirPrep = await readFileTool.prepare({ path: 'adir' }, ctx);
    await assert.rejects(
      () => dirPrep.execute(),
      (err) => err.code === 'EISDIR',
    );

    // Offset beyond file end
    const pastPrep = await readFileTool.prepare({ path: 'sample.txt', offset: 10, limit: 5 }, ctx);
    const pastResult = await pastPrep.execute();
    assert.equal(pastResult.output, '(no lines in range; file has 5 lines)');
    assert.equal(pastResult.display.meta, 'past end (5 lines)');

    // Outside workspace - policy and approval
    const outside = path.join(os.tmpdir(), 'outside-kestrel-test.txt');
    await fsp.writeFile(outside, 'outside content');
    try {
      const outsidePrep = await readFileTool.prepare({ path: outside }, ctx);
      assert.equal(outsidePrep.policy, 'outside');
      assert.equal(outsidePrep.approval.kind, 'outside');
      const outsideResult = await outsidePrep.execute();
      assert.ok(outsideResult.output.includes('outside content'));
    } finally {
      await fsp.unlink(outside).catch(() => {});
    }

    // Validation
    await assert.rejects(
      () => readFileTool.prepare({ path: '' }, ctx),
      /path is required/,
    );
    await assert.rejects(
      () => readFileTool.prepare({ path: 'sample.txt', offset: 0 }, ctx),
      /offset must be an integer >= 1/,
    );
    await assert.rejects(
      () => readFileTool.prepare({ path: 'sample.txt', limit: 0 }, ctx),
      /limit must be an integer from 1 to 2000/,
    );
  });
});

test('list_files lists directory, file, supports glob, hidden, ignored, maxResults, and outside paths', async () => {
  await withWorkspace(async ({ work }) => {
    await fsp.mkdir(path.join(work, 'src'));
    await fsp.mkdir(path.join(work, 'node_modules', 'pkg'), { recursive: true });
    await fsp.mkdir(path.join(work, '.git'));
    await fsp.mkdir(path.join(work, '.hidden'));
    await fsp.writeFile(path.join(work, 'src', 'main.ts'), 'x');
    await fsp.writeFile(path.join(work, 'src', 'util.js'), 'x');
    await fsp.writeFile(path.join(work, 'README.md'), 'x');
    await fsp.writeFile(path.join(work, 'node_modules', 'pkg', 'index.js'), 'x');
    await fsp.writeFile(path.join(work, '.git', 'config'), 'x');
    await fsp.writeFile(path.join(work, '.hidden', 'secret.txt'), 'x');

    const ctx = mockCtx(work);
    const prep = await listFilesTool.prepare({ path: '.', pattern: 'src/**/*.ts', maxResults: 10 }, ctx);
    assert.equal(prep.policy, 'auto');
    assert.equal(prep.approval, null);
    const result = await prep.execute();
    assert.ok(result.output.includes('src/main.ts'));
    assert.ok(!result.output.includes('src/util.js'));
    assert.ok(!result.output.includes('node_modules'));
    assert.ok(!result.output.includes('.git'));
    assert.ok(!result.output.includes('.hidden'));
    assert.ok(result.display.lines.some((l) => l.text.includes('src/main.ts')));
    assert.ok(result.output.includes('1 file'));

    // List a single file
    const filePrep = await listFilesTool.prepare({ path: 'README.md' }, ctx);
    const fileResult = await filePrep.execute();
    assert.equal(fileResult.output, 'README.md\n\n(1 file)');
    assert.equal(fileResult.display.meta, '1 file');

    // Include hidden and ignored
    const allPrep = await listFilesTool.prepare({ path: '.', includeHidden: true, includeIgnored: true }, ctx);
    const allResult = await allPrep.execute();
    assert.ok(allResult.output.includes('node_modules'));
    assert.ok(allResult.output.includes('.git'));
    assert.ok(allResult.output.includes('.hidden/secret.txt'));

    // MaxResults limits output
    const limitedPrep = await listFilesTool.prepare({ path: '.', maxResults: 1 }, ctx);
    const limitedResult = await limitedPrep.execute();
    assert.ok(limitedResult.output.includes('showing first 1'));

    // Outside workspace
    const outsideDir = path.join(os.tmpdir(), 'kestrel-outside-list');
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDir, 'outside.txt'), 'x');
    try {
      const outsidePrep = await listFilesTool.prepare({ path: outsideDir }, ctx);
      assert.equal(outsidePrep.policy, 'outside');
      assert.equal(outsidePrep.approval.kind, 'outside');
      const outsideResult = await outsidePrep.execute();
      assert.ok(outsideResult.output.includes('outside.txt'));
    } finally {
      await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
    }

    // Missing path
    const missingPrep = await listFilesTool.prepare({ path: 'does-not-exist' }, ctx);
    await assert.rejects(
      () => missingPrep.execute(),
      /ENOENT|no such file/,
    );

    // Validation
    await assert.rejects(
      () => listFilesTool.prepare({ maxResults: 0 }, ctx),
      /maxResults must be an integer from 1 to 1000/,
    );
    await assert.rejects(
      () => listFilesTool.prepare({ maxResults: 1001 }, ctx),
      /maxResults must be an integer from 1 to 1000/,
    );
  });
});
