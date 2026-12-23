import test from 'node:test';
import assert from 'node:assert/strict';
import { THEME_NAMES, getTheme, Painter, shouldUseColor } from '../src/theme.js';
import {
  PROVIDERS,
  PROVIDER_ORDER,
  getPreset,
  listProviders,
  isProviderId,
} from '../src/presets.js';
import { stripAnsi } from '../src/util/text.js';

test('themes expose the curated palettes with a complete token set', () => {
  assert.deepEqual(THEME_NAMES, ['ember', 'tide', 'mono']);
  const tokenKeys = [
    'accent', 'accentStrong', 'accentDim', 'muted', 'dim', 'text', 'bright', 'border',
    'code', 'codeBg', 'success', 'error', 'warning', 'info', 'tool', 'selectionBg',
    'selectionFg', 'add', 'del', 'addBg', 'delBg', 'spinner',
  ];
  for (const name of THEME_NAMES) {
    const theme = getTheme(name);
    assert.equal(typeof theme.label, 'string');
    for (const key of tokenKeys) {
      assert.match(theme[key], /^#[0-9a-fA-F]{6}$/, `${name}.${key}`);
    }
  }
  assert.equal(getTheme('ember').accent, '#E8A06B');
  assert.equal(getTheme('tide').accent, '#73C7C0');
  assert.equal(getTheme('mono').accent, '#F2F2F2');
  assert.equal(getTheme('does-not-exist'), getTheme('ember'));
});

test('Painter emits truecolor SGR codes when color is enabled', () => {
  const p = new Painter({ theme: 'ember', color: true });
  assert.equal(p.fg('accent', 'hi'), '\x1b[38;2;232;160;107mhi\x1b[0m');
  assert.equal(p.fg('#000000', 'x'), '\x1b[38;2;0;0;0mx\x1b[0m');
  assert.equal(p.fg('#abc', 'x'), '\x1b[38;2;170;187;204mx\x1b[0m');
  assert.equal(
    p.fg('error', 'bad', { bold: true, dim: true, italic: true, underline: true, strike: true }),
    '\x1b[1m\x1b[2m\x1b[3m\x1b[4m\x1b[9m\x1b[38;2;240;120;127mbad\x1b[0m',
  );
  // Unknown token names pass through as plain text when they are not hex.
  assert.equal(p.fg('unknown-token', 'plain'), 'plain\x1b[0m');

  assert.equal(p.bg('selectionBg', 'sel', { fg: 'selectionFg', bold: true }), '\x1b[1m\x1b[38;2;28;22;18m\x1b[48;2;232;160;107msel\x1b[0m');
  assert.equal(p.fgBg('addBg', 'x'), '\x1b[48;2;30;42;28mx\x1b[0m');
  assert.equal(p.bold('b'), '\x1b[1mb\x1b[22m');
  assert.equal(p.dim('d'), '\x1b[2md\x1b[22m');
  assert.equal(p.italic('i'), '\x1b[3mi\x1b[23m');
  assert.equal(p.underline('u'), '\x1b[4mu\x1b[24m');
  assert.equal(p.reset(), '\x1b[0m');

  assert.equal(stripAnsi(p.tone('success', 'ok')), 'ok');
  assert.match(p.tone('success', 'ok'), /38;2;156;196;138/);
  assert.match(p.tone('add', '+ line'), /48;2;30;42;28/);
  assert.match(p.tone('add', '+ line'), /38;2;156;196;138/);
  assert.match(p.tone('del', '- line'), /48;2;50;32;31/);
  assert.match(p.tone('del', '- line'), /38;2;240;120;127/);
  assert.match(p.tone('custom-tone', 'raw'), /raw/);
});

test('Painter with color disabled returns plain strings', () => {
  const p = new Painter({ theme: 'tide', color: false });
  assert.equal(p.fg('accent', 'hi'), 'hi');
  assert.equal(p.bg('selectionBg', 'x', { fg: 'text' }), 'x');
  assert.equal(p.bold('b'), 'b');
  assert.equal(p.dim('d'), 'd');
  assert.equal(p.italic('i'), 'i');
  assert.equal(p.underline('u'), 'u');
  assert.equal(p.reset(), '');
  assert.equal(p.tone('success', 'ok'), 'ok');
  assert.equal(p.tone('add', '+ x'), '+ x');
  assert.equal(p.tone('del', '- x'), '- x');
  // Empty color input still round-trips text.
  assert.equal(p.fg('accent', ''), '');
});

test('shouldUseColor honors explicit overrides, NO_COLOR, FORCE_COLOR, and TTY state', () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(shouldUseColor({ stream: tty, env: {} }), true);
  assert.equal(shouldUseColor({ stream: pipe, env: {} }), false);
  assert.equal(shouldUseColor({ stream: tty, env: {}, noColor: true }), false);
  assert.equal(shouldUseColor({ stream: tty, env: { NO_COLOR: '1' } }), false);
  assert.equal(shouldUseColor({ stream: tty, env: { NO_COLOR: '' } }), true);
  assert.equal(shouldUseColor({ stream: pipe, env: { FORCE_COLOR: '1' } }), true);
  assert.equal(shouldUseColor({ stream: tty, env: { FORCE_COLOR: '0' } }), false);
  assert.equal(shouldUseColor({ stream: tty, env: { FORCE_COLOR: '0', NO_COLOR: '1' } }), false);
  assert.equal(shouldUseColor({ stream: pipe, env: { NO_COLOR: '1', FORCE_COLOR: '1' } }), false);
  assert.equal(shouldUseColor({ stream: null, env: {} }), false);
});

test('presets list every provider in order with the required fields', () => {
  assert.deepEqual(PROVIDER_ORDER, ['anthropic', 'openai', 'openrouter', 'deepseek', 'groq', 'ollama', 'custom']);
  assert.deepEqual(listProviders().map((p) => p.id), PROVIDER_ORDER);
  for (const id of PROVIDER_ORDER) {
    const preset = getPreset(id);
    assert.ok(preset, id);
    assert.equal(preset.id, id);
    assert.ok(['anthropic', 'openai'].includes(preset.protocol));
    assert.equal(typeof preset.label, 'string');
    assert.equal(typeof preset.requiresKey, 'boolean');
    assert.equal(typeof preset.defaultModel, 'string');
    assert.ok(Array.isArray(preset.models));
    assert.ok(['max_tokens', 'max_completion_tokens'].includes(preset.maxTokensField));
    assert.ok(isProviderId(id));
    assert.equal(PROVIDERS[id], preset);
    if (id !== 'custom') {
      assert.match(preset.baseUrl, /^https?:\/\//);
      assert.ok(preset.defaultModel.length > 0);
      assert.ok(preset.models.includes(preset.defaultModel));
    }
  }
  assert.equal(PROVIDERS.anthropic.protocol, 'anthropic');
  assert.equal(PROVIDERS.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY');
  assert.equal(PROVIDERS.ollama.requiresKey, false);
  assert.equal(PROVIDERS.custom.requiresKey, false);
  assert.equal(PROVIDERS.custom.baseUrl, '');
  assert.equal(PROVIDERS.custom.apiKeyEnv, 'KESTREL_API_KEY');
  for (const id of ['openai', 'openrouter', 'deepseek', 'groq', 'ollama', 'custom']) {
    assert.equal(PROVIDERS[id].protocol, 'openai');
  }
  assert.equal(getPreset('nope'), null);
  assert.equal(isProviderId('nope'), false);
  assert.equal(isProviderId('toString'), false);
  assert.equal(isProviderId(''), false);
});
