import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  KestrelError,
  expandHome,
  resolveUserPath,
  isInside,
  isInsideReal,
  displayPath,
  getConfigDir,
  getDataDir,
  getPaths,
  ensureDir,
  atomicWrite,
  readJsonFile,
  readJsonFileSync,
  sha256,
  relativeTime,
  isTermux,
  isWindows,
} from '../src/paths.js';
import { withWorkspace, makeTempDir, removeDir } from '../scripts/test-helpers.js';

test('KestrelError carries code, hint, and optional cause', () => {
  const cause = new Error('root cause');
  const err = new KestrelError('went wrong', { code: 'BAD_THING', hint: 'try again', cause });
  assert.equal(err.name, 'KestrelError');
  assert.equal(err.message, 'went wrong');
  assert.equal(err.code, 'BAD_THING');
  assert.equal(err.hint, 'try again');
  assert.equal(err.cause, cause);
  assert.ok(err instanceof Error);
  const plain = new KestrelError('simple');
  assert.equal(plain.code, 'KESTREL_ERROR');
  assert.equal(plain.hint, '');
});

test('expandHome expands ~ and ~/ paths only', () => {
  const home = path.join(os.tmpdir(), 'kestrel-home-test');
  assert.equal(expandHome('~', home), home);
  assert.equal(expandHome('~/project', home), path.join(home, 'project'));
  assert.equal(expandHome('~\\project', home), path.join(home, 'project'));
  assert.equal(expandHome('relative/path', home), 'relative/path');
  assert.equal(expandHome('~someone/path', home), '~someone/path');
  assert.equal(expandHome('', home), '');
});

test('resolveUserPath resolves relative, absolute, and ~ paths against cwd', () => {
  const cwd = path.resolve('/tmp', 'kestrel-cwd');
  assert.equal(resolveUserPath('src/a.js', cwd), path.resolve(cwd, 'src/a.js'));
  assert.equal(resolveUserPath('../up.txt', cwd), path.resolve(cwd, '..', 'up.txt'));
  const abs = path.resolve('/tmp', 'elsewhere', 'file.txt');
  assert.equal(resolveUserPath(abs, cwd), abs);
  assert.equal(resolveUserPath('~/notes.txt', cwd), path.join(os.homedir(), 'notes.txt'));
});

test('isInside handles equal paths, nested paths, siblings, and traversal', () => {
  const parent = path.resolve('/tmp', 'work');
  assert.equal(isInside(parent, parent), true);
  assert.equal(isInside(path.join(parent, 'a', 'b.txt'), parent), true);
  assert.equal(isInside(path.join(parent, '..', 'other'), parent), false);
  assert.equal(isInside(path.resolve('/tmp', 'work2', 'a'), parent), false);
  assert.equal(isInside('relative', parent), false);
});

test('isInsideReal resolves symlinks and does not treat symlinked escapes as inside', async (t) => {
  const root = await makeTempDir('kestrel-real-');
  try {
    const inside = path.join(root, 'inside');
    const outside = path.join(root, 'outside');
    await fsp.mkdir(inside);
    await fsp.mkdir(outside);
    const realFile = path.join(inside, 'ok.txt');
    const outsideFile = path.join(outside, 'secret.txt');
    await fsp.writeFile(realFile, 'ok');
    await fsp.writeFile(outsideFile, 'secret');
    assert.equal(isInsideReal(realFile, inside), true);
    assert.equal(isInsideReal(outsideFile, inside), false);
    // A not-yet-existing file under an existing folder counts as inside.
    assert.equal(isInsideReal(path.join(inside, 'new.txt'), inside), true);

    let linked = false;
    try {
      await fsp.symlink(outside, path.join(inside, 'link'), 'junction');
      linked = true;
    } catch {
      try {
        await fsp.symlink(outsideFile, path.join(inside, 'link.txt'), 'file');
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (linked) {
      const escape = path.join(inside, 'link');
      assert.equal(isInsideReal(escape, inside), false);
    } else {
      t.diagnostic('symlink creation not permitted; skipped symlink escape assertion');
    }
  } finally {
    await removeDir(root);
  }
});

test('displayPath shows workspace-relative paths, dot, and outside absolute paths', () => {
  const cwd = path.resolve('/tmp', 'proj');
  assert.equal(displayPath(path.join(cwd, 'src', 'index.js'), cwd), 'src/index.js');
  assert.equal(displayPath(cwd, cwd), '.');
  const outside = path.resolve('/tmp', 'other', 'file.txt');
  assert.equal(displayPath(outside, cwd), outside);
});

test('getConfigDir, getDataDir, and getPaths honor KESTREL_HOME and platform variables', () => {
  const homeDir = path.resolve('/tmp', 'kestrel-home-xyz');
  const env = { KESTREL_HOME: homeDir };
  const paths = getPaths(env);
  assert.equal(paths.configDir, homeDir);
  assert.equal(paths.dataDir, homeDir);
  assert.equal(paths.configFile, path.join(homeDir, 'config.json'));
  assert.equal(paths.sessionsDir, path.join(homeDir, 'sessions'));
  assert.equal(paths.blobsDir, path.join(homeDir, 'checkpoints'));
  assert.equal(paths.historyFile, path.join(homeDir, 'history.json'));
  assert.equal(getConfigDir(env), homeDir);
  assert.equal(getDataDir(env), homeDir);

  // KESTREL_HOME expands a leading ~.
  const tilde = getConfigDir({ KESTREL_HOME: '~/kestrel-home' });
  assert.equal(tilde, path.join(os.homedir(), 'kestrel-home'));

  if (process.platform === 'win32') {
    assert.equal(getConfigDir({ APPDATA: 'C:\\Users\\x\\AppData\\Roaming' }), path.join('C:\\Users\\x\\AppData\\Roaming', 'kestrel'));
    assert.equal(getDataDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), path.join('C:\\Users\\x\\AppData\\Local', 'kestrel'));
  } else {
    assert.equal(getConfigDir({ XDG_CONFIG_HOME: '/xdg/config' }), path.join('/xdg/config', 'kestrel'));
    assert.equal(getDataDir({ XDG_DATA_HOME: '/xdg/data' }), path.join('/xdg/data', 'kestrel'));
  }
});

test('platform helpers expose expected booleans', () => {
  assert.equal(isWindows(), process.platform === 'win32');
  assert.equal(typeof isTermux, 'function');
  assert.equal(isTermux({}), false);
});

test('ensureDir creates nested directories and atomicWrite writes and replaces files', async () => {
  const root = await makeTempDir('kestrel-atomic-');
  try {
    const dir = path.join(root, 'a', 'b', 'c');
    await ensureDir(dir);
    assert.equal((await fsp.stat(dir)).isDirectory(), true);

    const file = path.join(dir, 'data.json');
    await atomicWrite(file, 'first', { mode: 0o600 });
    assert.equal(await fsp.readFile(file, 'utf8'), 'first');
    await atomicWrite(file, Buffer.from('second'), { mode: 0o600 });
    assert.equal(await fsp.readFile(file, 'utf8'), 'second');

    const entries = await fsp.readdir(dir);
    assert.deepEqual(entries, ['data.json'], 'no temporary files left behind');
    if (process.platform !== 'win32') {
      assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
    }
  } finally {
    await removeDir(root);
  }
});

test('readJsonFile and readJsonFileSync parse JSON, use fallbacks, and report bad JSON', async () => {
  const root = await makeTempDir('kestrel-json-');
  try {
    const good = path.join(root, 'good.json');
    const bad = path.join(root, 'bad.json');
    const missing = path.join(root, 'missing.json');
    await fsp.writeFile(good, '{"a":1,"b":[true,null]}');
    await fsp.writeFile(bad, '{not json');

    assert.deepEqual(await readJsonFile(good), { a: 1, b: [true, null] });
    assert.deepEqual(readJsonFileSync(good, {}), { a: 1, b: [true, null] });
    assert.equal(await readJsonFile(missing, 'fallback'), 'fallback');
    assert.equal(readJsonFileSync(missing, null), null);

    for (const reader of [() => readJsonFile(bad), () => readJsonFileSync(bad)]) {
      await assert.rejects(
        async () => reader(),
        (err) => {
          assert.ok(err instanceof KestrelError);
          assert.equal(err.code, 'BAD_JSON');
          assert.match(err.message, /Invalid JSON/);
          assert.match(err.hint, /kestrel setup/);
          return true;
        },
      );
    }

    // A directory path is not a JSON "file not found" case.
    await assert.rejects(() => readJsonFile(root));
  } finally {
    await removeDir(root);
  }
});

test('sha256 hashes strings and buffers identically', () => {
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(sha256('abc'), expected);
  assert.equal(sha256(Buffer.from('abc')), expected);
  assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('relativeTime formats recent and old timestamps', () => {
  const now = Date.parse('2026-06-15T12:00:00.000Z');
  assert.equal(relativeTime('2026-06-15T11:59:30.000Z', now), 'just now');
  assert.equal(relativeTime('2026-06-15T11:55:00.000Z', now), '5m ago');
  assert.equal(relativeTime('2026-06-15T09:00:00.000Z', now), '3h ago');
  assert.equal(relativeTime('2026-06-13T12:00:00.000Z', now), '2d ago');
  assert.equal(relativeTime('2026-04-01T00:00:00.000Z', now), '2026-04-01');
  assert.equal(relativeTime(now - 60000, now), '1m ago');
  assert.equal(relativeTime('not a date', now), 'unknown');
  // Future timestamps clamp to "just now".
  assert.equal(relativeTime('2026-06-16T00:00:00.000Z', now), 'just now');
});

test('atomicWrite cleans up temporary files when the target cannot be replaced', async () => {
  const root = await makeTempDir('kestrel-atomic-fail-');
  try {
    // Renaming a file over an existing directory must fail and leave no temp file.
    const dirTarget = path.join(root, 'target-dir');
    await fsp.mkdir(dirTarget);
    const before = new Set(await fsp.readdir(root));
    await assert.rejects(() => atomicWrite(dirTarget, 'data'));
    const after = await fsp.readdir(root);
    for (const name of after) {
      if (!before.has(name)) assert.fail(`leftover temp file: ${name}`);
      assert.ok(!name.endsWith('.tmp'), `leftover temp file: ${name}`);
    }
    assert.equal(fs.existsSync(dirTarget), true);
  } finally {
    await removeDir(root);
  }
});
