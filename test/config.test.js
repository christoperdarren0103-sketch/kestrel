import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  TOOL_NAMES,
  DEFAULT_CONFIG,
  CONFIG_HELP,
  normalizeConfig,
  loadConfig,
  stripDefaults,
  saveConfig,
  resolveApiKey,
  resolveSettings,
  MissingKeyError,
  assertKeyPresent,
  settingsIssue,
  redactConfig,
  setConfigValue,
  getConfigValue,
  providerDefaults,
  configFileDisplay,
} from '../src/config.js';
import { getPreset, PROVIDERS } from '../src/presets.js';
import { KestrelError, getPaths } from '../src/paths.js';
import { withWorkspace } from '../scripts/test-helpers.js';

function badConfig(fn, code, pattern, { hint = false } = {}) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof KestrelError);
    assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    assert.equal(typeof err.hint, 'string');
    if (hint) assert.ok(err.hint.length > 0);
    return true;
  });
}

test('DEFAULT_CONFIG and CONFIG_HELP describe every supported key', () => {
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  assert.equal(DEFAULT_CONFIG.provider, 'anthropic');
  assert.equal(DEFAULT_CONFIG.model, '');
  assert.equal(DEFAULT_CONFIG.baseUrl, '');
  assert.equal(DEFAULT_CONFIG.apiKey, '');
  assert.equal(DEFAULT_CONFIG.apiKeyEnv, '');
  assert.equal(DEFAULT_CONFIG.maxTokens, 8192);
  assert.equal(DEFAULT_CONFIG.temperature, null);
  assert.equal(DEFAULT_CONFIG.maxTokensField, '');
  assert.equal(DEFAULT_CONFIG.systemPrompt, '');
  assert.equal(DEFAULT_CONFIG.theme, 'ember');
  assert.equal(DEFAULT_CONFIG.maxToolRounds, 25);
  assert.equal(DEFAULT_CONFIG.commandTimeoutMs, 120000);
  assert.equal(DEFAULT_CONFIG.contextWindow, 0);
  assert.deepEqual(DEFAULT_CONFIG.permissions, { allow: [] });
  assert.equal(DEFAULT_CONFIG.checkpoints, true);

  const helpKeys = CONFIG_HELP.map(([k]) => k);
  assert.deepEqual(helpKeys, [
    'provider',
    'model',
    'baseUrl',
    'apiKey',
    'apiKeyEnv',
    'maxTokens',
    'temperature',
    'maxTokensField',
    'systemPrompt',
    'theme',
    'maxToolRounds',
    'commandTimeoutMs',
    'contextWindow',
    'permissions.allow',
    'checkpoints',
  ]);
  assert.deepEqual(TOOL_NAMES, ['read_file', 'write_file', 'edit_file', 'list_files', 'grep', 'run_command']);
});

test('normalizeConfig fills defaults and sanitizes values', () => {
  const config = normalizeConfig({});
  assert.equal(config.provider, 'anthropic');
  assert.equal(config.model, '');
  assert.equal(config.baseUrl, '');
  assert.equal(config.maxTokens, 8192);
  assert.equal(config.temperature, null);
  assert.equal(config.maxTokensField, '');
  assert.equal(config.theme, 'ember');
  assert.equal(config.maxToolRounds, 25);
  assert.equal(config.commandTimeoutMs, 120000);
  assert.equal(config.contextWindow, 0);
  assert.deepEqual(config.permissions, { allow: [] });
  assert.equal(config.checkpoints, true);
  assert.notEqual(normalizeConfig(null).permissions, normalizeConfig(undefined).permissions);

  const custom = normalizeConfig({
    provider: ' custom ',
    model: '  my-model  ',
    baseUrl: '  http://localhost:11434/v1/// ',
    apiKey: '  secret  ',
    apiKeyEnv: ' MY_KEY ',
    maxTokens: '4096',
    temperature: '0.7',
    maxTokensField: 'max_completion_tokens',
    systemPrompt: 'Be brief.',
    theme: 'tide',
    maxToolRounds: '7',
    commandTimeoutMs: 30000,
    contextWindow: 128000,
    permissions: { allow: ['read_file', ' read_file ', 'grep', '', 'all'] },
    checkpoints: false,
  });
  assert.equal(custom.provider, 'custom');
  assert.equal(custom.model, 'my-model');
  assert.equal(custom.baseUrl, 'http://localhost:11434/v1');
  assert.equal(custom.apiKey, 'secret');
  assert.equal(custom.apiKeyEnv, 'MY_KEY');
  assert.equal(custom.maxTokens, 4096);
  assert.equal(custom.temperature, 0.7);
  assert.equal(custom.maxTokensField, 'max_completion_tokens');
  assert.equal(custom.systemPrompt, 'Be brief.');
  assert.equal(custom.theme, 'tide');
  assert.equal(custom.maxToolRounds, 7);
  assert.equal(custom.commandTimeoutMs, 30000);
  assert.equal(custom.contextWindow, 128000);
  assert.deepEqual(custom.permissions.allow, ['read_file', 'grep', 'all']);
  assert.equal(custom.checkpoints, false);
});

test('normalizeConfig clamps out-of-range numbers and falls back on invalid values', () => {
  const config = normalizeConfig({
    maxTokens: 'not-a-number',
    maxToolRounds: 0,
    commandTimeoutMs: 500,
    contextWindow: -5,
    temperature: 9,
    maxTokensField: 'bogus',
    theme: 'neon',
  });
  assert.equal(config.maxTokens, 8192);
  assert.equal(config.maxToolRounds, 25);
  assert.equal(config.commandTimeoutMs, 120000);
  assert.equal(config.contextWindow, 0);
  assert.equal(config.temperature, null);
  assert.equal(config.maxTokensField, '');
  assert.equal(config.theme, 'ember');

  const high = normalizeConfig({
    maxTokens: 9_999_999,
    maxToolRounds: 500,
    commandTimeoutMs: 9_999_999,
    contextWindow: 9_999_999_999,
    temperature: 2,
    maxTokensField: 'max_tokens',
  });
  assert.equal(high.maxTokens, 1_000_000);
  assert.equal(high.maxToolRounds, 100);
  assert.equal(high.commandTimeoutMs, 3_600_000);
  assert.equal(high.contextWindow, 10_000_000);
  assert.equal(high.temperature, 2);
  assert.equal(high.maxTokensField, 'max_tokens');

  assert.equal(normalizeConfig({ temperature: 0 }).temperature, 0);
  assert.equal(normalizeConfig({ temperature: '' }).temperature, null);
  assert.equal(normalizeConfig({ temperature: null }).temperature, null);
  assert.equal(normalizeConfig({ temperature: 'abc' }).temperature, null);
  assert.equal(normalizeConfig({ maxTokens: 12.9 }).maxTokens, 12);
  assert.equal(normalizeConfig({ maxTokens: 0 }).maxTokens, 8192);
  // checkpoints is coerced to a boolean; anything except undefined defaults true.
  assert.equal(normalizeConfig({ checkpoints: 0 }).checkpoints, false);
  assert.equal(normalizeConfig({ checkpoints: 'yes' }).checkpoints, true);
  assert.equal(normalizeConfig({ permissions: null }).permissions.allow.length, 0);
});

test('normalizeConfig rejects unknown providers and unknown pre-approved tools', () => {
  badConfig(
    () => normalizeConfig({ provider: 'mystery' }),
    'BAD_CONFIG',
    /Unknown provider "mystery"/,
  );
  badConfig(
    () => normalizeConfig({ permissions: { allow: ['read_file', 'rm_rf'] } }),
    'BAD_CONFIG',
    /Unknown tool in permissions\.allow: rm_rf/,
  );
});

test('stripDefaults keeps only settings that differ from defaults', () => {
  assert.deepEqual(stripDefaults(normalizeConfig({})), {});
  const stripped = stripDefaults(
    normalizeConfig({
      provider: 'openai',
      model: 'gpt-5',
      maxTokens: 4096,
      checkpoints: false,
      permissions: { allow: ['read_file'] },
      theme: 'mono',
    }),
  );
  assert.deepEqual(stripped, {
    provider: 'openai',
    model: 'gpt-5',
    maxTokens: 4096,
    theme: 'mono',
    permissions: { allow: ['read_file'] },
    checkpoints: false,
  });
  const withAllow = stripDefaults(normalizeConfig({ permissions: { allow: ['grep'] } }));
  assert.deepEqual(withAllow, { permissions: { allow: ['grep'] } });
});

test('saveConfig and loadConfig round-trip through KESTREL_HOME', async () => {
  await withWorkspace(async ({ home }) => {
    const paths = getPaths({ KESTREL_HOME: home });
    const missing = await loadConfig({ env: {}, paths });
    assert.equal(missing.exists, false);
    assert.equal(missing.path, paths.configFile);
    assert.equal(missing.config.provider, 'anthropic');

    const saved = await saveConfig(
      {
        provider: 'openai',
        model: 'gpt-5',
        apiKey: 'sk-test',
        theme: 'tide',
        maxTokens: 2048,
        permissions: { allow: ['read_file'] },
      },
      { paths, compact: true },
    );
    assert.equal(saved.provider, 'openai');
    const raw = JSON.parse(await fsp.readFile(paths.configFile, 'utf8'));
    assert.deepEqual(raw, {
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'sk-test',
      maxTokens: 2048,
      theme: 'tide',
      permissions: { allow: ['read_file'] },
    });
    const loaded = await loadConfig({ env: {}, paths });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.provider, 'openai');
    assert.equal(loaded.config.apiKey, 'sk-test');
    assert.equal(loaded.config.theme, 'tide');
    assert.deepEqual(loaded.config.permissions.allow, ['read_file']);
    assert.equal(loaded.config.apiKeyEnv, '');

    // Non-compact save writes every normalized key.
    await saveConfig(normalizeConfig({ provider: 'ollama' }), { paths, compact: false });
    const full = JSON.parse(await fsp.readFile(paths.configFile, 'utf8'));
    assert.equal(full.provider, 'ollama');
    assert.equal(full.theme, 'ember');
    assert.deepEqual(full.permissions, { allow: [] });

    // Malformed JSON is reported clearly.
    await fsp.writeFile(paths.configFile, '{oops');
    await assert.rejects(
      () => loadConfig({ env: {}, paths }),
      (err) => err instanceof KestrelError && err.code === 'BAD_JSON',
    );
  });
});

test('resolveApiKey prefers literal config keys, then custom env names, then preset env names', () => {
  const anthropic = getPreset('anthropic');
  assert.deepEqual(resolveApiKey({ apiKey: 'literal', apiKeyEnv: 'CUSTOM_KEY' }, anthropic, { CUSTOM_KEY: 'env-val' }), {
    key: 'literal',
    source: 'config',
    envName: '',
  });
  assert.deepEqual(resolveApiKey({ apiKey: '', apiKeyEnv: 'CUSTOM_KEY' }, anthropic, { CUSTOM_KEY: 'env-val', ANTHROPIC_API_KEY: 'other' }), {
    key: 'env-val',
    source: 'env',
    envName: 'CUSTOM_KEY',
  });
  assert.deepEqual(resolveApiKey({ apiKey: '', apiKeyEnv: '' }, anthropic, { ANTHROPIC_API_KEY: 'anthropic-key' }), {
    key: 'anthropic-key',
    source: 'env',
    envName: 'ANTHROPIC_API_KEY',
  });
  assert.deepEqual(resolveApiKey({ apiKey: '', apiKeyEnv: 'MISSING' }, anthropic, { ANTHROPIC_API_KEY: 'x' }), {
    key: '',
    source: 'none',
    envName: 'MISSING',
  });
  // Empty env values are ignored.
  assert.equal(resolveApiKey({ apiKeyEn: '' , apiKeyEnv: '' }, anthropic, { ANTHROPIC_API_KEY: '' }).source, 'none');
});

test('resolveSettings uses defaults and environment overrides for the configured provider', () => {
  const config = normalizeConfig({
    provider: 'anthropic',
    model: '',
    temperature: 0.3,
    maxToolRounds: 9,
    contextWindow: 200000,
  });
  const settings = resolveSettings(config, { env: { ANTHROPIC_API_KEY: 'sk-ant' } });
  assert.equal(settings.provider, 'anthropic');
  assert.equal(settings.protocol, 'anthropic');
  assert.equal(settings.preset.id, 'anthropic');
  assert.equal(settings.model, 'claude-sonnet-4-5');
  assert.equal(settings.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(settings.maxTokens, 8192);
  assert.equal(settings.maxTokensField, 'max_tokens');
  assert.equal(settings.temperature, 0.3);
  assert.equal(settings.apiKey, 'sk-ant');
  assert.equal(settings.apiKeySource, 'env');
  assert.equal(settings.apiKeyEnvName, 'ANTHROPIC_API_KEY');
  assert.equal(settings.requiresKey, true);
  assert.equal(settings.maxToolRounds, 9);
  assert.equal(settings.contextWindow, 200000);
  assert.equal(settings.providerFromConfig, true);
  assert.equal(settings.envMatches, true);

  const overridden = resolveSettings(config, {
    env: {
      ANTHROPIC_API_KEY: 'sk-ant',
      KESTREL_MODEL: 'claude-haiku-4-5',
      KESTREL_BASE_URL: 'https://proxy.example.test/v1/',
      KESTREL_MAX_TOKENS: '1234',
    },
  });
  assert.equal(overridden.model, 'claude-haiku-4-5');
  assert.equal(overridden.baseUrl, 'https://proxy.example.test/v1');
  assert.equal(overridden.maxTokens, 1234);

  // Explicit model parameter wins over the environment.
  assert.equal(resolveSettings(config, { env: { KESTREL_MODEL: 'env-model' }, model: 'flag-model' }).model, 'flag-model');
  // Invalid max token env values are ignored.
  assert.equal(resolveSettings(config, { env: { KESTREL_MAX_TOKENS: 'abc' } }).maxTokens, 8192);
  assert.equal(resolveSettings(config, { env: { KESTREL_MAX_TOKENS: '-5' } }).maxTokens, 8192);
  assert.equal(resolveSettings(config, { env: { KESTREL_MAX_TOKENS: '1024.9' } }).maxTokens, 1024);
});

test('resolveSettings never mixes config values from a different provider', () => {
  const config = normalizeConfig({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    baseUrl: 'https://anthropic-proxy.example.test/v1',
    apiKey: 'anthropic-secret',
    apiKeyEnv: 'CUSTOM_ANTHROPIC_KEY',
    maxTokensField: 'max_tokens',
    maxTokens: 2048,
  });

  // Env switches the provider: config model/baseUrl/key/maxTokensField must be ignored.
  const viaEnv = resolveSettings(config, {
    env: {
      KESTREL_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-ant',
      KESTREL_MODEL: 'gpt-4.1',
    },
  });
  assert.equal(viaEnv.provider, 'openai');
  assert.equal(viaEnv.protocol, 'openai');
  assert.equal(viaEnv.model, 'gpt-4.1');
  assert.equal(viaEnv.baseUrl, 'https://api.openai.com/v1');
  assert.equal(viaEnv.apiKey, 'sk-openai');
  assert.equal(viaEnv.apiKeySource, 'env');
  assert.equal(viaEnv.apiKeyEnvName, 'OPENAI_API_KEY');
  assert.equal(viaEnv.maxTokensField, 'max_completion_tokens');
  assert.equal(viaEnv.maxTokens, 2048); // maxTokens is not provider-specific
  assert.equal(viaEnv.providerFromConfig, false);
  assert.equal(viaEnv.envMatches, true);

  // Explicit --provider different from the configured/env provider also isolates values.
  const viaFlag = resolveSettings(config, {
    provider: 'deepseek',
    env: {
      DEEPSEEK_API_KEY: 'ds-key',
      KESTREL_MODEL: 'should-be-ignored',
      KESTREL_BASE_URL: 'https://should-be-ignored.example.test/v1',
    },
  });
  assert.equal(viaFlag.provider, 'deepseek');
  assert.equal(viaFlag.model, 'deepseek-chat');
  assert.equal(viaFlag.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(viaFlag.apiKey, 'ds-key');
  assert.equal(viaFlag.apiKeyEnvName, 'DEEPSEEK_API_KEY');
  assert.equal(viaFlag.envMatches, false);
  assert.equal(viaFlag.providerFromConfig, false);

  const viaFlagNoKey = resolveSettings(config, { provider: 'deepseek', env: {} });
  assert.equal(viaFlagNoKey.apiKey, '');
  assert.equal(viaFlagNoKey.apiKeySource, 'none');

  // Explicit --provider matching the configured provider still uses its config.
  const same = resolveSettings(config, {
    provider: 'anthropic',
    env: { ANTHROPIC_API_KEY: 'env-key' },
  });
  assert.equal(same.providerFromConfig, true);
  assert.equal(same.apiKey, 'anthropic-secret');
  assert.equal(same.apiKeySource, 'config');
  assert.equal(same.apiKeyEnvName, 'CUSTOM_ANTHROPIC_KEY');
  assert.equal(same.baseUrl, 'https://anthropic-proxy.example.test/v1');
  assert.equal(same.model, 'claude-sonnet-4-5');
});

test('resolveSettings handles custom and keyless providers', () => {
  const custom = normalizeConfig({
    provider: 'custom',
    model: 'local-model',
    baseUrl: 'http://127.0.0.1:8000/v1/',
    maxTokensField: 'max_completion_tokens',
  });
  const settings = resolveSettings(custom, { env: {} });
  assert.equal(settings.provider, 'custom');
  assert.equal(settings.model, 'local-model');
  assert.equal(settings.baseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(settings.requiresKey, false);
  assert.equal(settings.apiKey, '');
  assert.equal(settings.maxTokensField, 'max_completion_tokens');

  const ollama = resolveSettings(normalizeConfig({ provider: 'ollama' }), { env: {} });
  assert.equal(ollama.model, 'qwen2.5-coder:7b');
  assert.equal(ollama.baseUrl, 'http://localhost:11434/v1');
  assert.equal(ollama.requiresKey, false);

  // Anthropic always reports max_tokens regardless of maxTokensField.
  const anthropic = resolveSettings(normalizeConfig({ provider: 'anthropic', maxTokensField: 'max_completion_tokens' }), { env: {} });
  assert.equal(anthropic.maxTokensField, 'max_tokens');

  assert.throws(
    () => resolveSettings(normalizeConfig({}), { env: {}, provider: 'nope' }),
    (err) => err.code === 'BAD_PROVIDER' && /Unknown provider "nope"/.test(err.message),
  );
});

test('assertKeyPresent and MissingKeyError report the right environment variable', () => {
  const anthropic = resolveSettings(normalizeConfig({ provider: 'anthropic' }), { env: {} });
  assert.throws(
    () => assertKeyPresent(anthropic),
    (err) => {
      assert.ok(err instanceof MissingKeyError);
      assert.equal(err.code, 'NO_API_KEY');
      assert.equal(err.envName, 'ANTHROPIC_API_KEY');
      assert.equal(err.provider, 'anthropic');
      assert.match(err.message, /No API key found for Anthropic/);
      assert.match(err.hint, /ANTHROPIC_API_KEY/);
      return true;
    },
  );
  const withKey = resolveSettings(normalizeConfig({ provider: 'anthropic' }), { env: { ANTHROPIC_API_KEY: 'k' } });
  assert.doesNotThrow(() => assertKeyPresent(withKey));
  const ollama = resolveSettings(normalizeConfig({ provider: 'ollama' }), { env: {} });
  assert.doesNotThrow(() => assertKeyPresent(ollama));
});

test('settingsIssue finds the first blocking problem and returns null when ready', () => {
  const issueOf = (config, env = {}) => settingsIssue(resolveSettings(normalizeConfig(config), { env }));

  const missingKey = issueOf({ provider: 'anthropic' });
  assert.equal(missingKey.code, 'NO_API_KEY');

  const noBase = issueOf({ provider: 'custom', model: 'm' });
  assert.equal(noBase.code, 'NO_BASE_URL');
  assert.match(noBase.hint, /base ?url/i);

  const badBase = issueOf({ provider: 'custom', model: 'm', baseUrl: 'ftp://example.test/v1' });
  assert.equal(badBase.code, 'BAD_BASE_URL');

  const noModel = issueOf({ provider: 'custom', baseUrl: 'http://localhost:8000/v1' });
  assert.equal(noModel.code, 'NO_MODEL');

  const customKeyed = issueOf({ provider: 'custom', model: 'm', baseUrl: 'http://localhost:8000/v1', apiKey: 'x' });
  assert.equal(customKeyed, null);

  const ollama = issueOf({ provider: 'ollama' });
  assert.equal(ollama, null);

  const openai = issueOf({ provider: 'openai', model: 'gpt-5', apiKey: 'sk' });
  assert.equal(openai, null);
});

test('redactConfig hides literal API keys without dropping other fields', () => {
  const config = normalizeConfig({ provider: 'openai', model: 'gpt-5', apiKey: 'sk-secret', theme: 'tide' });
  const redacted = redactConfig(config);
  assert.equal(redacted.apiKey, '••••••••');
  assert.equal(redacted.model, 'gpt-5');
  assert.equal(redacted.theme, 'tide');
  assert.equal(config.apiKey, 'sk-secret');
  assert.equal(redactConfig(normalizeConfig({})).apiKey, '');
});

test('setConfigValue validates and coerces every supported key', () => {
  const base = normalizeConfig({});
  assert.equal(setConfigValue(base, 'model', '  new-model  ').model, 'new-model');
  assert.equal(setConfigValue(base, 'baseUrl', 'https://example.test/v1///').baseUrl, 'https://example.test/v1');
  assert.equal(setConfigValue(base, 'baseUrl', '').baseUrl, '');
  assert.equal(setConfigValue(base, 'apiKey', '  key ').apiKey, 'key');
  assert.equal(setConfigValue(base, 'apiKeyEnv', ' MY_ENV ').apiKeyEnv, 'MY_ENV');
  assert.equal(setConfigValue(base, 'maxTokens', '4096').maxTokens, 4096);
  assert.equal(setConfigValue(base, 'temperature', '0.5').temperature, 0.5);
  assert.equal(setConfigValue(base, 'temperature', 'none').temperature, null);
  assert.equal(setConfigValue(base, 'temperature', 'null').temperature, null);
  assert.equal(setConfigValue(base, 'maxTokensField', 'auto').maxTokensField, '');
  assert.equal(setConfigValue(base, 'maxTokensField', 'max_tokens').maxTokensField, 'max_tokens');
  assert.equal(setConfigValue(base, 'maxTokensField', 'max_completion_tokens').maxTokensField, 'max_completion_tokens');
  assert.equal(setConfigValue(base, 'systemPrompt', '  Hello  ').systemPrompt, 'Hello');
  assert.equal(setConfigValue(base, 'systemPrompt', '').systemPrompt, '');
  assert.equal(setConfigValue(base, 'theme', 'tide').theme, 'tide');
  assert.equal(setConfigValue(base, 'maxToolRounds', '12').maxToolRounds, 12);
  assert.equal(setConfigValue(base, 'commandTimeoutMs', '5000').commandTimeoutMs, 5000);
  assert.equal(setConfigValue(base, 'contextWindow', '64000').contextWindow, 64000);
  assert.equal(setConfigValue(base, 'checkpoints', 'off').checkpoints, false);
  assert.equal(setConfigValue(base, 'checkpoints', 'YES').checkpoints, true);

  const allow1 = setConfigValue(base, 'permissions.allow', 'read_file, grep  list_files');
  assert.deepEqual(allow1.permissions.allow, ['read_file', 'grep', 'list_files']);
  const allow2 = setConfigValue(base, 'permissions.allow', '["read_file","all"]');
  assert.deepEqual(allow2.permissions.allow, ['read_file', 'all']);
  const allow3 = setConfigValue(allow1, 'permissions.allow', '[]');
  assert.deepEqual(allow3.permissions.allow, []);
  const allow4 = setConfigValue(allow1, 'permissions.allow', '');
  assert.deepEqual(allow4.permissions.allow, []);
  // Input config is not mutated.
  assert.deepEqual(base.permissions.allow, []);
  assert.deepEqual(allow1.permissions.allow, ['read_file', 'grep', 'list_files']);
});

test('setConfigValue resets provider-specific settings when switching providers', () => {
  const start = normalizeConfig({
    provider: 'custom',
    model: 'my-model',
    baseUrl: 'http://localhost:8000/v1',
    apiKey: 'secret',
    apiKeyEnv: 'CUSTOM_ENV',
    maxTokensField: 'max_completion_tokens',
    theme: 'tide',
    maxTokens: 4096,
    permissions: { allow: ['grep'] },
  });
  const switched = setConfigValue(start, 'provider', 'openrouter');
  assert.equal(switched.provider, 'openrouter');
  assert.equal(switched.model, '');
  assert.equal(switched.baseUrl, '');
  assert.equal(switched.apiKey, '');
  assert.equal(switched.apiKeyEnv, '');
  assert.equal(switched.maxTokensField, '');
  // Unrelated settings survive.
  assert.equal(switched.theme, 'tide');
  assert.equal(switched.maxTokens, 4096);
  assert.deepEqual(switched.permissions.allow, ['grep']);
});

test('setConfigValue rejects invalid keys and values with helpful errors', () => {
  const base = normalizeConfig({});
  badConfig(() => setConfigValue(base, 'nope', 'x'), 'BAD_CONFIG_KEY', /Unknown config key "nope"/);
  badConfig(() => setConfigValue(base, 'provider', 'wat'), 'BAD_CONFIG', /Unknown provider/);
  badConfig(() => setConfigValue(base, 'baseUrl', 'ftp://x'), 'BAD_CONFIG', /must start with http/);
  badConfig(() => setConfigValue(base, 'maxTokens', '0'), 'BAD_CONFIG', /1 to 1000000/);
  badConfig(() => setConfigValue(base, 'maxTokens', '1.5'), 'BAD_CONFIG', /integer/);
  badConfig(() => setConfigValue(base, 'maxTokens', 'abc'), 'BAD_CONFIG', /integer/);
  badConfig(() => setConfigValue(base, 'temperature', '3'), 'BAD_CONFIG', /0 to 2/);
  badConfig(() => setConfigValue(base, 'maxTokensField', 'weird'), 'BAD_CONFIG', /max_tokens/);
  badConfig(() => setConfigValue(base, 'theme', 'neon'), 'BAD_CONFIG', /Unknown theme/);
  badConfig(() => setConfigValue(base, 'maxToolRounds', '0'), 'BAD_CONFIG', /1 to 100/);
  badConfig(() => setConfigValue(base, 'maxToolRounds', '101'), 'BAD_CONFIG', /1 to 100/);
  badConfig(() => setConfigValue(base, 'commandTimeoutMs', '999'), 'BAD_CONFIG', /1000 to 3600000/);
  badConfig(() => setConfigValue(base, 'contextWindow', '-1'), 'BAD_CONFIG', /non-negative/);
  badConfig(() => setConfigValue(base, 'checkpoints', 'maybe'), 'BAD_CONFIG', /true or false/);
  badConfig(() => setConfigValue(base, 'permissions.allow', 'read_file, bogus'), 'BAD_CONFIG', /Unknown tool/);
  badConfig(() => setConfigValue(base, 'permissions.allow', '["read_file",'), 'BAD_CONFIG', /could not be parsed/);
});

test('getConfigValue reads fields and rejects unknown keys', () => {
  const config = normalizeConfig({ provider: 'openai', model: 'gpt-5', permissions: { allow: ['read_file'] } });
  assert.equal(getConfigValue(config, 'provider'), 'openai');
  assert.equal(getConfigValue(config, 'model'), 'gpt-5');
  assert.equal(getConfigValue(config, 'maxTokens'), 8192);
  assert.deepEqual(getConfigValue(config, 'permissions.allow'), ['read_file']);
  badConfig(() => getConfigValue(config, 'permissions'), 'BAD_CONFIG_KEY', /Unknown config key/);
  badConfig(() => getConfigValue(config, 'notAKey'), 'BAD_CONFIG_KEY');
  badConfig(() => getConfigValue(config, ''), 'BAD_CONFIG_KEY');
});

test('providerDefaults and configFileDisplay are stable helpers', () => {
  assert.equal(providerDefaults('anthropic'), PROVIDERS.anthropic);
  assert.equal(providerDefaults('missing'), null);
  const paths = getPaths({ KESTREL_HOME: path.join(process.cwd(), 'virtual-home') });
  const shown = configFileDisplay(paths);
  assert.equal(shown, path.relative(process.cwd(), paths.configFile) || paths.configFile);
});
