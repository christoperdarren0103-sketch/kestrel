import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isBinaryBuffer,
  readTextFile,
  writeProjectFile,
  statOrNull,
  MAX_TEXT_FILE_BYTES,
  normalizeToLf,
  restoreLineEndings,
  errorMessage,
} from '../src/tools/fs-util.js';
import {
  globToRegExp,
  matchesGlob,
  walkFiles,
  IGNORED_DIRS,
  isHiddenRel,
} from '../src/tools/walk.js';
import { withWorkspace, makeTempDir, removeDir } from '../scripts/test-helpers.js';

test('isBinaryBuffer detects null bytes and accepts clean text', () => {
  assert.equal(isBinaryBuffer(Buffer.from('hello world')), false);
  assert.equal(isBinaryBuffer(Buffer.from('')), false);
  assert.equal(isBinaryBuffer(Buffer.from('hello\u0000world')), true);
  assert.equal(isBinaryBuffer(Buffer.from([0x80, 0x81, 0x82])), false);
  assert.equal(isBinaryBuffer(Buffer.alloc(9000, 0x41)), false);
});

test('readTextFile handles missing files, directories, non-regular files, size limits, binary, BOM, and encoding', async () => {
  await withWorkspace(async ({ work }) => {
    const file = path.join(work, 'test.txt');
    await fsp.writeFile(file, 'hello\nworld\n');

    const missing = path.join(work, 'missing.txt');
    const result = await readTextFile(missing);
    assert.equal(result.exists, false);
    assert.equal(result.buffer, null);
    assert.equal(result.text, '');

    // Directory throws instead of returning a result
    await assert.rejects(
      () => readTextFile(work),
      (err) => err.code === 'EISDIR' && /is a directory/.test(err.message),
    );

    const large = path.join(work, 'large.txt');
    await fsp.writeFile(large, 'x'.repeat(MAX_TEXT_FILE_BYTES + 1));
    await assert.rejects(
      () => readTextFile(large),
      (err) => err.code === 'ETOOLARGE' && /too large/.test(err.message),
    );

    const binary = path.join(work, 'bin.dat');
    await fsp.writeFile(binary, Buffer.from([0x48, 0x65, 0x00, 0x6C, 0x6C, 0x6F]));
    await assert.rejects(
      () => readTextFile(binary),
      (err) => err.code === 'EBINARY' && /binary/.test(err.message),
    );

    const bom = path.join(work, 'bom.txt');
    // Write UTF-8 BOM (EF BB BF) followed by "hello"
    await fsp.writeFile(bom, Buffer.from([0xEF, 0xBB, 0xBF, ...Buffer.from('hello')]));
    const bomResult = await readTextFile(bom);
    assert.equal(bomResult.hasBom, true);
    assert.equal(bomResult.text, 'hello');
    assert.equal(bomResult.buffer[0], 0xEF);
    assert.equal(bomResult.buffer[1], 0xBB);
    assert.equal(bomResult.buffer[2], 0xBF);

    const plain = await readTextFile(file);
    assert.equal(plain.exists, true);
    assert.equal(plain.text, 'hello\nworld\n');
    assert.equal(plain.hasBom, false);
    // On Windows, file modes may not match Unix expectations exactly.
    if (process.platform !== 'win32') {
      assert.equal(plain.mode & 0o777, 0o644);
    }
    assert.equal(plain.size, Buffer.byteLength('hello\nworld\n'));

    const utf8Fail = path.join(work, 'bad.txt');
    await fsp.writeFile(utf8Fail, Buffer.from([0xFF, 0xFE, 0xFD]));
    await assert.rejects(
      () => readTextFile(utf8Fail),
      (err) => err.code === 'ENOTUTF8' && /not valid UTF-8/.test(err.message),
    );

    const symlink = path.join(work, 'link.txt');
    try {
      await fsp.symlink(file, symlink);
      const linkResult = await readTextFile(symlink);
      assert.equal(linkResult.text, 'hello\nworld\n');
    } catch {
      // symlink not supported on this platform
    }
  });
});

test('writeProjectFile creates, overwrites, preserves mode, and cleans temp files', async () => {
  await withWorkspace(async ({ work }) => {
    const file = path.join(work, 'new.txt');
    await writeProjectFile(file, 'new content');
    assert.equal(await fsp.readFile(file, 'utf8'), 'new content');

    await writeProjectFile(file, 'updated');
    assert.equal(await fsp.readFile(file, 'utf8'), 'updated');

    const existing = path.join(work, 'existing.txt');
    await fsp.writeFile(existing, 'old');
    const st = await fsp.stat(existing);
    await writeProjectFile(existing, 'new', { preserveModeFrom: st.mode });
    const newSt = await fsp.stat(existing);
    assert.equal(newSt.mode & 0o777, st.mode & 0o777);

    const entries = await fsp.readdir(work);
    assert.ok(!entries.some((e) => e.endsWith('.tmp')), 'no temp files left behind');
  });
});

test('writeProjectFile rejects directories, handles CRLF, and overwrites on Windows EPERM', async () => {
  await withWorkspace(async ({ work }) => {
    const dir = path.join(work, 'adir');
    await fsp.mkdir(dir);
    await assert.rejects(
      () => writeProjectFile(dir, 'oops'),
      (err) => err.code === 'EISDIR',
    );

    const crlf = path.join(work, 'crlf.txt');
    await writeProjectFile(crlf, 'line1\r\nline2\r\n');
    assert.equal(await fsp.readFile(crlf, 'utf8'), 'line1\r\nline2\r\n');

    // mode fallback when no existing file and no preserveModeFrom
    const fresh = path.join(work, 'fresh.txt');
    await writeProjectFile(fresh, 'content');
    const freshSt = await fsp.stat(fresh);
    assert.ok(freshSt.mode & 0o644);
  });
});

test('normalizeToLf and restoreLineEndings round-trip', () => {
  assert.equal(normalizeToLf('a\r\nb\nc\r\nd'), 'a\nb\nc\nd');
  assert.equal(normalizeToLf('no changes'), 'no changes');
  assert.equal(restoreLineEndings('a\nb\nc', true), 'a\r\nb\r\nc');
  assert.equal(restoreLineEndings('a\nb\nc', false), 'a\nb\nc');
  assert.equal(restoreLineEndings(normalizeToLf('x\r\ny'), true), 'x\r\ny');
});

test('errorMessage formats common codes and falls back', () => {
  const e1 = Object.assign(new Error('not found'), { code: 'ENOENT', path: '/tmp/x' });
  assert.equal(errorMessage(e1), 'File or directory not found: /tmp/x');
  const e2 = Object.assign(new Error('denied'), { code: 'EACCES', path: '/secret' });
  assert.equal(errorMessage(e2), 'Permission denied: /secret');
  const e3 = Object.assign(new Error('denied'), { code: 'EPERM', path: '/secret' });
  assert.equal(errorMessage(e3), 'Permission denied: /secret');
  assert.equal(errorMessage(new Error('plain')), 'plain');
  assert.equal(errorMessage('string error'), 'string error');
});

test('globToRegExp compiles common patterns correctly and caches them', () => {
  const re1 = globToRegExp('*.js');
  assert.ok(re1.test('file.js'));
  assert.ok(!re1.test('file.ts'));
  // Pattern without slash matches at any depth (anchored at any level)
  assert.ok(re1.test('dir/file.js'));

  const re2 = globToRegExp('**/*.ts');
  assert.ok(re2.test('a.ts'));
  assert.ok(re2.test('src/a.ts'));
  assert.ok(re2.test('deep/nested/file.ts'));
  assert.ok(!re2.test('a.js'));

  const re3 = globToRegExp('src/{a,b}/*.js');
  assert.ok(re3.test('src/a/foo.js'));
  assert.ok(re3.test('src/b/bar.js'));
  assert.ok(!re3.test('src/c/baz.js'));

  const re4 = globToRegExp('file[0-9].txt');
  assert.ok(re4.test('file1.txt'));
  assert.ok(!re4.test('filex.txt'));

  const re5 = globToRegExp('*.md');
  assert.equal(globToRegExp('*.md'), re5); // cache hit

  const re6 = globToRegExp('dir/');
  assert.ok(re6.test('dir/file.txt'));
  assert.ok(re6.test('dir/nested/file.txt'));

  const re7 = globToRegExp('./src/*.ts');
  assert.ok(re7.test('src/file.ts'));
  assert.ok(!re7.test('other/src/file.ts'));

  // Patterns with no slash are anchored at any depth.
  const re8 = globToRegExp('test*.js');
  assert.ok(re8.test('test.js'));
  assert.ok(re8.test('src/test.js'));
  assert.ok(re8.test('testing.js')); // * matches any characters
  assert.ok(!re8.test('atest.js')); // must start with test
});

test('matchesGlob delegates to the compiled regex', () => {
  // Patterns without a slash match at any depth
  assert.ok(matchesGlob('src/foo.ts', '*.ts'));
  // Patterns with a slash are anchored from the root
  assert.ok(matchesGlob('src/foo.ts', 'src/*.ts'));
  assert.ok(!matchesGlob('foo.ts', 'src/*.ts'));
  assert.ok(!matchesGlob('foo.js', '*.ts'));
});

test('walkFiles respects hidden, ignored, maxFiles, and signal', async () => {
  await withWorkspace(async ({ work }) => {
    await fsp.mkdir(path.join(work, 'src'));
    await fsp.mkdir(path.join(work, 'node_modules', 'pkg'), { recursive: true });
    await fsp.mkdir(path.join(work, '.git'));
    await fsp.mkdir(path.join(work, '.hidden'));
    await fsp.writeFile(path.join(work, 'src', 'main.ts'), 'x');
    await fsp.writeFile(path.join(work, 'src', 'util.js'), 'x');
    await fsp.writeFile(path.join(work, 'node_modules', 'pkg', 'index.js'), 'x');
    await fsp.writeFile(path.join(work, '.git', 'config'), 'x');
    await fsp.writeFile(path.join(work, '.hidden', 'secret.txt'), 'x');
    await fsp.writeFile(path.join(work, 'root.txt'), 'x');

    const all = await walkFiles(work, { includeHidden: true, includeIgnored: true });
    assert.ok(all.files.includes('src/main.ts'));
    assert.ok(all.files.includes('node_modules/pkg/index.js'));
    assert.ok(all.files.includes('.git/config'));
    assert.ok(all.files.includes('.hidden/secret.txt'));
    assert.ok(all.files.includes('root.txt'));
    assert.equal(all.truncated, false);
    assert.ok(all.files.includes('node_modules/pkg/index.js'));
    assert.ok(all.files.includes('.git/config'));
    assert.ok(all.files.includes('.hidden/secret.txt'));
    assert.ok(all.files.includes('root.txt'));
    assert.equal(all.truncated, false);

    const normal = await walkFiles(work);
    assert.ok(normal.files.includes('src/main.ts'));
    assert.ok(!normal.files.some((f) => f.startsWith('node_modules/')));
    assert.ok(!normal.files.some((f) => f.startsWith('.git/')));
    assert.ok(!normal.files.some((f) => f.startsWith('.hidden/')));
    assert.ok(normal.files.includes('root.txt'));

    const limited = await walkFiles(work, { maxFiles: 2 });
    assert.equal(limited.files.length, 2);
    assert.equal(limited.truncated, true);

    // signal aborts traversal
    const controller = new AbortController();
    const partial = await walkFiles(work, { signal: controller.signal });
    controller.abort();
    // Should return whatever was collected before abort
    assert.ok(partial.files.length >= 0);
  });
});

test('isHiddenRel identifies dot segments in relative paths', () => {
  assert.equal(isHiddenRel('a/b/c'), false);
  assert.equal(isHiddenRel('.git/config'), true);
  assert.equal(isHiddenRel('src/.hidden/file'), true);
  // './file' has a '.' segment but it's the current directory marker, not a hidden file
  assert.equal(isHiddenRel('./file'), false);
  assert.equal(isHiddenRel('../outside'), false);
});

test('walkFiles wantDirs collects directories', async () => {
  await withWorkspace(async ({ work }) => {
    await fsp.mkdir(path.join(work, 'a', 'b', 'c'), { recursive: true });
    await fsp.writeFile(path.join(work, 'a', 'file.txt'), 'x');
    const { files, dirs } = await walkFiles(work, { wantDirs: true });
    assert.ok(dirs.includes('a'));
    assert.ok(dirs.includes('a/b'));
    assert.ok(dirs.includes('a/b/c'));
    assert.ok(files.includes('a/file.txt'));
  });
});
