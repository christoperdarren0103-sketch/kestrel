import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitDiffLines,
  diffLines,
  previewDiff,
  formatDiffForPrompt,
  diffTone,
} from '../src/util/diff.js';

test('splitDiffLines normalizes CRLF, drops one trailing newline, and handles empty input', () => {
  assert.deepEqual(splitDiffLines(''), []);
  assert.deepEqual(splitDiffLines(null), []);
  assert.deepEqual(splitDiffLines('a\nb'), ['a', 'b']);
  assert.deepEqual(splitDiffLines('a\r\nb\r\n'), ['a', 'b']);
  assert.deepEqual(splitDiffLines('a\n\n'), ['a', '']);
  assert.deepEqual(splitDiffLines('\n'), ['']);
});

test('diffLines returns unchanged content as same ops with line numbers', () => {
  const diff = diffLines('a\nb\nc\n', 'a\nb\nc\n');
  assert.equal(diff.added, 0);
  assert.equal(diff.removed, 0);
  assert.deepEqual(
    diff.ops.map((op) => [op.type, op.text, op.oldLine, op.newLine]),
    [
      ['same', 'a', 1, 1],
      ['same', 'b', 2, 2],
      ['same', 'c', 3, 3],
    ],
  );
});

test('diffLines tracks additions, removals, and line numbers', () => {
  const diff = diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\nfour\n');
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.deepEqual(
    diff.ops.map((op) => [op.type, op.text]),
    [
      ['same', 'one'],
      ['del', 'two'],
      ['add', 'TWO'],
      ['same', 'three'],
      ['add', 'four'],
    ],
  );
  const byText = Object.fromEntries(diff.ops.map((op) => [`${op.type}:${op.text}`, op]));
  assert.equal(byText['same:one'].oldLine, 1);
  assert.equal(byText['same:one'].newLine, 1);
  assert.equal(byText['del:two'].oldLine, 2);
  assert.equal(byText['del:two'].newLine, null);
  assert.equal(byText['add:TWO'].oldLine, null);
  assert.equal(byText['add:TWO'].newLine, 2);
  assert.equal(byText['same:three'].oldLine, 3);
  assert.equal(byText['same:three'].newLine, 3);
  assert.equal(byText['add:four'].newLine, 4);
});

test('diffLines handles empty sides', () => {
  const fromEmpty = diffLines('', 'a\nb\n');
  assert.equal(fromEmpty.added, 2);
  assert.equal(fromEmpty.removed, 0);
  assert.deepEqual(fromEmpty.ops.map((o) => [o.type, o.text]), [
    ['add', 'a'],
    ['add', 'b'],
  ]);

  const toEmpty = diffLines('a\nb', '');
  assert.equal(toEmpty.added, 0);
  assert.equal(toEmpty.removed, 2);
  assert.deepEqual(toEmpty.ops.map((o) => [o.type, o.text]), [
    ['del', 'a'],
    ['del', 'b'],
  ]);

  const bothEmpty = diffLines('', '');
  assert.deepEqual(bothEmpty.ops, []);
  assert.equal(bothEmpty.added, 0);
  assert.equal(bothEmpty.removed, 0);
});

test('previewDiff returns nothing for identical content and collapses far changes with gaps', () => {
  assert.deepEqual(previewDiff(diffLines('same', 'same').ops), []);

  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const afterLines = before.split('\n');
  afterLines[0] = 'changed first';
  afterLines[29] = 'changed last';
  const diff = diffLines(before, afterLines.join('\n'));
  const preview = previewDiff(diff.ops, { context: 1, maxLines: 12 });
  assert.ok(preview.some((op) => op.type === 'gap'), 'expected a gap between distant changes');
  assert.ok(preview.some((op) => op.type === 'del' && op.text === 'line 1'));
  assert.ok(preview.some((op) => op.type === 'add' && op.text === 'changed first'));
  assert.ok(preview.some((op) => op.type === 'add' && op.text === 'changed last'));
  assert.ok(preview.length <= 12);
});

test('previewDiff caps output at maxLines and appends a gap when truncated', () => {
  const before = Array.from({ length: 20 }, (_, i) => `a${i}`).join('\n');
  const after = Array.from({ length: 20 }, (_, i) => `b${i}`).join('\n');
  const preview = previewDiff(diffLines(before, after).ops, { context: 1, maxLines: 4 });
  assert.equal(preview.length, 5);
  assert.equal(preview[preview.length - 1].type, 'gap');
});

test('previewDiff merges nearby context windows', () => {
  const diff = diffLines('a\nb\nc\nd\ne\n', 'a\nB\nc\nD\ne\n');
  const preview = previewDiff(diff.ops, { context: 1, maxLines: 20 });
  assert.ok(!preview.some((op) => op.type === 'gap'));
  assert.deepEqual(
    preview.map((op) => `${op.type}:${op.text}`),
    ['same:a', 'del:b', 'add:B', 'same:c', 'del:d', 'add:D', 'same:e'],
  );
});

test('formatDiffForPrompt prefixes lines and diffTone maps tones', () => {
  const diff = diffLines('a\nb\n', 'a\nc\n');
  assert.deepEqual(formatDiffForPrompt(diff.ops, { context: 0, maxLines: 10 }), ['- b', '+ c']);
  assert.deepEqual(formatDiffForPrompt(diff.ops, { context: 1, maxLines: 10 }), ['  a', '- b', '+ c']);
  assert.equal(diffTone('add'), 'diff-add');
  assert.equal(diffTone('del'), 'diff-del');
  assert.equal(diffTone('gap'), 'dim');
  assert.equal(diffTone('same'), 'dim');
});
