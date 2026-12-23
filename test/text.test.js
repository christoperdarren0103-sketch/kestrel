import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stripAnsi,
  charWidth,
  displayWidth,
  truncate,
  truncateAnsi,
  padEnd,
  padStart,
  wrapLongLine,
  wrapWordsText,
  wrapAnsiHard,
  wrapAnsiWords,
  formatBytes,
  formatDuration,
  formatTokens,
  shortPath,
  slugify,
  isTermux,
} from '../src/util/text.js';

test('stripAnsi removes SGR and cursor sequences but keeps plain text', () => {
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m plain'), 'red plain');
  assert.equal(stripAnsi('\x1b[1;38;2;255;0;0mbold\x1b[22m'), 'bold');
  assert.equal(stripAnsi('no codes'), 'no codes');
  assert.equal(stripAnsi(''), '');
});

test('charWidth and displayWidth account for wide, combining and control characters', () => {
  assert.equal(charWidth('a'.codePointAt(0)), 1);
  assert.equal(charWidth('你'.codePointAt(0)), 2);
  assert.equal(charWidth('😀'.codePointAt(0)), 2);
  assert.equal(charWidth(0x0301), 0); // combining accent
  assert.equal(charWidth(0x200d), 0); // zero-width joiner
  assert.equal(charWidth(0x0a), 0); // newline
  assert.equal(charWidth(0x00), 0);
  assert.equal(displayWidth('hello'), 5);
  assert.equal(displayWidth('你好a'), 5);
  assert.equal(displayWidth('\x1b[31mred\x1b[0m'), 3);
  assert.equal(displayWidth('e\u0301'), 1);
  assert.equal(displayWidth(''), 0);
});

test('truncate respects display width and ellipsis', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello', 0), '');
  assert.equal(truncate('hello', -1), '');
  assert.equal(truncate('hello world', 8), 'hello w…');
  assert.equal(truncate('hello', 1), '…');
  assert.equal(truncate('你好世界', 5), '你好…');
  // A wide character that does not fit is dropped rather than overflowing.
  assert.equal(truncate('你好世界', 4), '你…');
  assert.equal(displayWidth(truncate('你好世界', 4)), 3);
  assert.ok(displayWidth(truncate('你好世界', 4)) <= 4);
  assert.equal(truncate('abcdef', 4, '..'), 'ab..');
});

test('truncateAnsi keeps escape sequences and resets when styled', () => {
  assert.equal(truncateAnsi('hello', 10), 'hello');
  assert.equal(truncateAnsi('hello', 3), 'he…');
  assert.equal(truncateAnsi('hello', 0), '');
  const styled = truncateAnsi('\x1b[31mhello\x1b[0m', 4);
  assert.equal(styled, '\x1b[31mhel…\x1b[0m');
  assert.equal(stripAnsi(styled), 'hel…');
  const fits = truncateAnsi('\x1b[32mok\x1b[0m', 5);
  assert.equal(fits, '\x1b[32mok\x1b[0m');
});

test('padEnd and padStart use display width', () => {
  assert.equal(padEnd('abc', 6), 'abc   ');
  assert.equal(padEnd('abc', 2), 'abc');
  assert.equal(padStart('abc', 6), '   abc');
  assert.equal(padStart('abc', 3), 'abc');
  assert.equal(padEnd('你好', 5), '你好 ');
  assert.equal(padStart('你好', 5), ' 你好');
});

test('wrapLongLine hard-wraps by display cells', () => {
  assert.deepEqual(wrapLongLine('abcdefgh', 3), ['abc', 'def', 'gh']);
  assert.deepEqual(wrapLongLine('abcdefgh', 100), ['abcdefgh']);
  assert.deepEqual(wrapLongLine('', 5), ['']);
  assert.deepEqual(wrapLongLine('a', 0), ['a']);
  assert.deepEqual(wrapLongLine('你好世', 4), ['你好', '世']);
  assert.deepEqual(wrapLongLine('abcdef', 1), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('wrapWordsText wraps words and preserves indentation and blank lines', () => {
  assert.deepEqual(wrapWordsText('hello world', 5), ['hello', 'world']);
  assert.deepEqual(wrapWordsText('hello world', 20), ['hello world']);
  assert.deepEqual(wrapWordsText('  hello world', 10), ['  hello', '  world']);
  assert.deepEqual(wrapWordsText('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrapWordsText('hello\n\nworld', 20), ['hello', '', 'world']);
  assert.deepEqual(wrapWordsText('', 10), ['']);
  assert.deepEqual(wrapWordsText('abcd ef', 4), ['abcd', 'ef']);
  assert.deepEqual(wrapWordsText('one   two\tthree', 20), ['one two three']);
  assert.deepEqual(wrapWordsText('  ', 10), ['  ']);
  // Every wrapped line fits unless a single indent/word cannot.
  const long = wrapWordsText('alpha beta gamma delta epsilon zeta eta theta', 12);
  for (const line of long) assert.ok(displayWidth(line) <= 12, line);
});

test('wrapAnsiHard wraps styled text and keeps each line self-contained', () => {
  const plain = wrapAnsiHard('abcdefgh', 4).map(stripAnsi);
  assert.deepEqual(plain, ['abcd', 'efgh']);
  for (const line of wrapAnsiHard('\x1b[31mabcdef\x1b[0m', 4)) {
    assert.ok(line.endsWith('\x1b[0m'), 'line ends with reset');
    assert.match(line, /^\x1b\[31m/);
    assert.ok(displayWidth(line) <= 4);
  }
  const prefixed = wrapAnsiHard('abcdef', 3, '> ').map(stripAnsi);
  assert.deepEqual(prefixed, ['> abc', '> def']);
  const explicit = wrapAnsiHard('ab\ncd', 10).map(stripAnsi);
  assert.deepEqual(explicit, ['ab', 'cd']);
  const mixed = wrapAnsiHard('a\x1b[31mbc\x1b[0mdef', 3);
  assert.ok(mixed.every((l) => l.endsWith('\x1b[0m')));
  assert.equal(stripAnsi(mixed[0]), 'abc');
  assert.equal(stripAnsi(mixed[1]), 'def');
});

test('wrapAnsiWords wraps words, keeps styles, and handles long words', () => {
  const lines = wrapAnsiWords('hello world foo', 11);
  assert.deepEqual(lines.map(stripAnsi), ['hello world', 'foo']);
  assert.deepEqual(wrapAnsiWords('', 10).map(stripAnsi), ['']);
  assert.deepEqual(wrapAnsiWords('a\n\nb', 10).map(stripAnsi), ['a', '', 'b']);
  const wrappedLong = wrapAnsiWords('abcdefgh', 4).map(stripAnsi);
  assert.deepEqual(wrappedLong, ['abcd', 'efgh']);
  const styled = wrapAnsiWords('\x1b[1mbold words here\x1b[0m', 8).map(stripAnsi);
  assert.deepEqual(styled, ['bold', 'words', 'here']);
  for (const line of wrapAnsiWords('\x1b[1mbold words here\x1b[0m', 8)) {
    assert.ok(line.endsWith('\x1b[0m'));
    assert.ok(displayWidth(line) <= 8);
  }
  // A word too long for the line is broken and does not overflow.
  for (const line of wrapAnsiWords('short supercalifragilistic', 6)) {
    assert.ok(displayWidth(line) <= 6, `${JSON.stringify(stripAnsi(line))} width ${displayWidth(line)}`);
  }
});

test('formatBytes, formatDuration and formatTokens format human-readable values', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(10240), '10 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(NaN), '?');

  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(499), '499ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(65000), '1m 5s');

  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1000), '1.0k');
  assert.equal(formatTokens(9999), '10.0k');
  assert.equal(formatTokens(15000), '15k');
  assert.equal(formatTokens(NaN), '0');
});

test('shortPath and slugify produce compact display strings', () => {
  assert.equal(shortPath('C:\\proj\\a\\b.js', 'C:\\proj'), 'a/b.js');
  assert.equal(shortPath('/home/me/project', '/home/me/project'), '.');
  assert.equal(shortPath('/other/file.txt', '/home/me/project'), '/other/file.txt');
  assert.equal(shortPath('/home/me/project/src/index.js', '/home/me/project', 10), 'src/index…');

  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('  ---  '), 'session');
  assert.equal(slugify('A'.repeat(80), 10), 'aaaaaaaaaa');
  assert.equal(slugify('Über Café'), 'ber-caf');
});

test('isTermux detects Termux environments', () => {
  assert.equal(isTermux({}), false);
  assert.equal(isTermux({ TERMUX_VERSION: '0.118' }), true);
  assert.equal(isTermux({ PREFIX: '/data/data/com.termux/files/usr' }), true);
  assert.equal(isTermux({ PREFIX: '/usr' }), false);
});
