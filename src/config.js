import path from 'node:path';
import { getPaths, readJsonFile, atomicWrite, KestrelError, ensureDir } from './paths.js';
import { PROVIDERS, getPreset, isProviderId, PROVIDER_ORDER } from './presets.js';
import { THEME_NAMES } from './theme.js';

export const TOOL_NAMES = ['read_file', 'write_file', 'edit_file', 'list_files', 'grep', 'run_command'];

export const DEFAULT_CONFIG = Object.freeze({
  provider: 'anthropic',
  model: '',
  baseUrl: '',
  apiKey: '',
  apiKeyEnv: '',
  maxTokens: 8192,
  temperature: null,
  maxTokensField: '',
  systemPrompt: '',
  theme: 'ember',
  maxToolRounds: 25,
  commandTimeoutMs: 120000,
  contextWindow: 0,
  permissions: { allow: [] },
  checkpoints: true,
});

export const CONFIG_HELP = [
  ['provider', `Provider id: ${PROVIDER_ORDER.join(' | ')}`],
  ['model', 'Model id (empty uses the provider default)'],
  ['baseUrl', 'API base URL, including the version path (empty uses the preset)'],
  ['apiKey', 'Literal API key. Prefer apiKeyEnv for safety'],
  ['apiKeyEnv', 'Environment variable that holds the API key'],
  ['maxTokens', 'Maximum output tokens (default 8192)'],
  ['temperature', 'Sampling temperature 0–2, or "none" to omit it'],
  ['maxTokensField', 'OpenAI-compatible field: max_tokens or max_completion_tokens'],
  ['systemPrompt', 'Extra system instructions appended to every request'],
  ['theme', `Color theme: ${THEME_NAMES.join(' | ')}`],
  ['maxToolRounds', 'Maximum tool batches per user message (default 25)'],
  ['commandTimeoutMs', 'Shell command timeout in milliseconds (default 120000)'],
  ['contextWindow', 'Optional context size for auto-compaction hints (0 = off)'],
  ['permissions.allow', 'Comma-separated tool names pre-approved without asking, or "all"'],
  ['checkpoints', 'Snapshot files before edits so /undo can restore them (default true)'],
];

function cloneDefaults() {
  return { ...DEFAULT_CONFIG, permissions: { allow: [] } };
}

function asPositiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return fallback;
  return Math.min(i, max);
}

function normalizeAllow(list) {
  const arr = Array.isArray(list) ? list : [];
  const out = [];
  for (const raw of arr) {
    const item = String(raw).trim();
    if (!item) continue;
    if (item !== 'all' && !TOOL_NAMES.includes(item)) {
      throw new KestrelError(`Unknown tool in permissions.allow: ${item}`, {
        code: 'BAD_CONFIG',
        hint: `Use "all" or any of: ${TOOL_NAMES.join(', ')}`,
      });
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function normalizeConfig(raw) {
  const base = cloneDefaults();
  const input = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...base, ...input };
  const provider = String(merged.provider || 'anthropic').trim();
  if (!isProviderId(provider)) {
    throw new KestrelError(`Unknown provider "${provider}" in config.`, {
      code: 'BAD_CONFIG',
      hint: `Use one of: ${PROVIDER_ORDER.join(', ')}. Run \`kestrel setup\` to reconfigure.`,
    });
  }
  const config = {
    provider,
    model: String(merged.model ?? '').trim(),
    baseUrl: String(merged.baseUrl ?? '').trim().replace(/\/+$/, ''),
    apiKey: String(merged.apiKey ?? '').trim(),
    apiKeyEnv: String(merged.apiKeyEnv ?? '').trim(),
    maxTokens: asPositiveInt(merged.maxTokens, base.maxTokens, { min: 1, max: 1000000 }),
    temperature: null,
    maxTokensField: ['', 'max_tokens', 'max_completion_tokens'].includes(String(merged.maxTokensField ?? ''))
      ? String(merged.maxTokensField ?? '')
      : '',
    systemPrompt: String(merged.systemPrompt ?? ''),
    theme: THEME_NAMES.includes(String(merged.theme)) ? String(merged.theme) : 'ember',
    maxToolRounds: asPositiveInt(merged.maxToolRounds, base.maxToolRounds, { min: 1, max: 100 }),
    commandTimeoutMs: asPositiveInt(merged.commandTimeoutMs, base.commandTimeoutMs, { min: 1000, max: 3600000 }),
    contextWindow: asPositiveInt(merged.contextWindow, 0, { min: 0, max: 10000000 }),
    permissions: {
      allow: normalizeAllow(input.permissions && typeof input.permissions === 'object' ? input.permissions.allow : []),
    },
    checkpoints: input.checkpoints === undefined ? true : Boolean(input.checkpoints),
  };
  if (merged.temperature !== null && merged.temperature !== undefined && merged.temperature !== '') {
    const t = Number(merged.temperature);
    if (Number.isFinite(t) && t >= 0 && t <= 2) config.temperature = t;
  }
  return config;
}

export async function loadConfig({ env = process.env, paths = getPaths(env) } = {}) {
  const raw = await readJsonFile(paths.configFile, null);
  const config = normalizeConfig(raw || {});
  return { config, exists: raw !== null, path: paths.configFile, paths };
}

export function stripDefaults(config) {
  // Persist only values that differ from defaults to keep the file readable.
  const out = { ...config };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (key === 'permissions') continue;
    if (JSON.stringify(out[key]) === JSON.stringify(DEFAULT_CONFIG[key])) delete out[key];
  }
  if (out.permissions && out.permissions.allow && out.permissions.allow.length === 0) delete out.permissions;
  return out;
}

export async function saveConfig(config, { paths = getPaths(), compact = false } = {}) {
  const normalized = normalizeConfig(config);
  const toWrite = compact ? stripDefaults(normalized) : normalized;
  await ensureDir(paths.configDir);
  await atomicWrite(paths.configFile, JSON.stringify(toWrite, null, 2) + '\n', { mode: 0o600 });
  return normalized;
}

export function resolveApiKey(config, preset, env = process.env) {
  if (config.apiKey) return { key: config.apiKey, source: 'config', envName: '' };
  const envName = config.apiKeyEnv || preset.apiKeyEnv;
  if (envName && env[envName]) return { key: env[envName], source: 'env', envName };
  return { key: '', source: 'none', envName };
}

export function resolveSettings(config, { env = process.env, model, provider } = {}) {
  const providerId = String(provider || env.KESTREL_PROVIDER || config.provider).trim();
  const preset = getPreset(providerId);
  if (!preset) {
    throw new KestrelError(`Unknown provider "${providerId}".`, {
      code: 'BAD_PROVIDER',
      hint: `Use one of: ${PROVIDER_ORDER.join(', ')}.`,
    });
  }
  // Track where the effective provider came from so values belonging to a
  // different provider are never mixed together.
  const envProvider = String(env.KESTREL_PROVIDER || '').trim();
  const configProvider = String(config.provider || 'anthropic').trim();
  const baseProvider = envProvider || configProvider;
  const flagDiffers = Boolean(provider) && providerId !== baseProvider;
  const envMatches = !flagDiffers;
  const providerFromConfig = providerId === configProvider && !flagDiffers;
  const modelOverride = model || (envMatches ? env.KESTREL_MODEL || '' : '');
  const configModel = providerFromConfig ? config.model || '' : '';
  const envBaseUrl = envMatches && env.KESTREL_BASE_URL ? env.KESTREL_BASE_URL : '';
  const configBaseUrl = providerFromConfig ? config.baseUrl || '' : '';
  const baseUrl = String(envBaseUrl || configBaseUrl || preset.baseUrl || '').trim().replace(/\/+$/, '');
  const maxTokensFromEnv = env.KESTREL_MAX_TOKENS ? Number(env.KESTREL_MAX_TOKENS) : NaN;
  const maxTokens = Number.isFinite(maxTokensFromEnv) && maxTokensFromEnv > 0 ? Math.trunc(maxTokensFromEnv) : config.maxTokens;
  let keyInfo;
  if (providerFromConfig) {
    keyInfo = resolveApiKey(config, preset, env);
  } else {
    const envName = preset.apiKeyEnv;
    keyInfo = envName && env[envName] ? { key: env[envName], source: 'env', envName } : { key: '', source: 'none', envName };
  }
  const apiKeyEnvName = (providerFromConfig && config.apiKeyEnv) || preset.apiKeyEnv;
  return {
    provider: providerId,
    protocol: preset.protocol,
    preset,
    model: modelOverride || configModel || preset.defaultModel,
    baseUrl,
    maxTokens,
    maxTokensField: preset.protocol === 'anthropic' ? 'max_tokens' : (providerFromConfig && config.maxTokensField) || preset.maxTokensField || 'max_tokens',
    temperature: config.temperature,
    apiKey: keyInfo.key,
    apiKeySource: keyInfo.source,
    apiKeyEnvName,
    requiresKey: preset.requiresKey,
    maxToolRounds: config.maxToolRounds,
    commandTimeoutMs: config.commandTimeoutMs,
    contextWindow: config.contextWindow,
    systemPrompt: config.systemPrompt,
    theme: config.theme,
    permissions: config.permissions,
    checkpoints: config.checkpoints,
    envMatches,
    providerFromConfig,
  };
}

export class MissingKeyError extends KestrelError {
  constructor(settings) {
    const envName = settings.apiKeyEnvName;
    super(
      `No API key found for ${settings.preset.label}.`,
      {
        code: 'NO_API_KEY',
        hint: `Set ${envName} in your shell, or run \`kestrel setup\` to store a key.`,
      },
    );
    this.name = 'MissingKeyError';
    this.envName = envName;
    this.provider = settings.provider;
  }
}

export function assertKeyPresent(settings) {
  if (settings.requiresKey && !settings.apiKey) throw new MissingKeyError(settings);
}

// Return the first blocking configuration problem for a resolved settings
// object, or null when the app is ready to talk to the provider.
export function settingsIssue(settings) {
  if (settings.requiresKey && !settings.apiKey) return new MissingKeyError(settings);
  if (!settings.baseUrl) {
    return new KestrelError(`${settings.preset.label} needs a base URL.`, {
      code: 'NO_BASE_URL',
      hint: 'Run `kestrel setup`, or set it with `kestrel config set baseUrl <url>` (custom servers usually end in /v1).',
    });
  }
  if (!/^https?:\/\//i.test(settings.baseUrl)) {
    return new KestrelError(`Invalid base URL: ${settings.baseUrl}`, {
      code: 'BAD_BASE_URL',
      hint: 'The base URL must start with http:// or https://.',
    });
  }
  if (!settings.model) {
    return new KestrelError(`${settings.preset.label} needs a model name.`, {
      code: 'NO_MODEL',
      hint: 'Run `kestrel setup`, or set one with `kestrel config set model <name>`.',
    });
  }
  return null;
}

export function redactConfig(config) {
  const copy = JSON.parse(JSON.stringify(config));
  if (copy.apiKey) copy.apiKey = '••••••••';
  return copy;
}

function coerceConfigValue(key, raw) {
  const value = typeof raw === 'string' ? raw.trim() : raw;
  switch (key) {
    case 'provider':
      if (!isProviderId(String(value))) {
        throw new KestrelError(`Unknown provider "${value}".`, { code: 'BAD_CONFIG', hint: `Use one of: ${PROVIDER_ORDER.join(', ')}` });
      }
      return String(value);
    case 'model':
      return String(value ?? '').trim();
    case 'baseUrl': {
      const s = String(value ?? '').trim().replace(/\/+$/, '');
      if (s && !/^https?:\/\//i.test(s)) {
        throw new KestrelError('baseUrl must start with http:// or https://', { code: 'BAD_CONFIG' });
      }
      return s;
    }
    case 'apiKey':
      return String(value ?? '').trim();
    case 'apiKeyEnv':
      return String(value ?? '').trim();
    case 'maxTokens': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 1000000) throw new KestrelError('maxTokens must be an integer from 1 to 1000000.', { code: 'BAD_CONFIG' });
      return n;
    }
    case 'temperature': {
      if (value === '' || value === 'none' || value === 'null' || value === null) return null;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 2) throw new KestrelError('temperature must be a number from 0 to 2, or "none".', { code: 'BAD_CONFIG' });
      return n;
    }
    case 'maxTokensField': {
      if (value === '' || value === 'auto') return '';
      if (value !== 'max_tokens' && value !== 'max_completion_tokens') {
        throw new KestrelError('maxTokensField must be max_tokens, max_completion_tokens, or auto.', { code: 'BAD_CONFIG' });
      }
      return value;
    }
    case 'systemPrompt':
      return String(value ?? '');
    case 'theme':
      if (!THEME_NAMES.includes(String(value))) {
        throw new KestrelError(`Unknown theme "${value}".`, { code: 'BAD_CONFIG', hint: `Use one of: ${THEME_NAMES.join(', ')}` });
      }
      return String(value);
    case 'maxToolRounds': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new KestrelError('maxToolRounds must be an integer from 1 to 100.', { code: 'BAD_CONFIG' });
      return n;
    }
    case 'commandTimeoutMs': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1000 || n > 3600000) throw new KestrelError('commandTimeoutMs must be an integer from 1000 to 3600000.', { code: 'BAD_CONFIG' });
      return n;
    }
    case 'contextWindow': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) throw new KestrelError('contextWindow must be a non-negative integer.', { code: 'BAD_CONFIG' });
      return n;
    }
    case 'checkpoints': {
      const s = String(value).toLowerCase();
      if (['true', '1', 'on', 'yes'].includes(s)) return true;
      if (['false', '0', 'off', 'no'].includes(s)) return false;
      throw new KestrelError('checkpoints must be true or false.', { code: 'BAD_CONFIG' });
    }
    case 'permissions.allow': {
      let items;
      if (Array.isArray(value)) items = value;
      else {
        const s = String(value ?? '').trim();
        if (s === '') items = [];
        else if (s === '[]') items = [];
        else if (s.startsWith('[')) {
          try {
            items = JSON.parse(s);
          } catch {
            throw new KestrelError('permissions.allow looks like JSON but could not be parsed.', { code: 'BAD_CONFIG' });
          }
        } else items = s.split(/[,\s]+/).filter(Boolean);
      }
      return normalizeAllow(items);
    }
    default:
      throw new KestrelError(`Unknown config key "${key}".`, {
        code: 'BAD_CONFIG_KEY',
        hint: `Valid keys: ${CONFIG_HELP.map(([k]) => k).join(', ')}`,
      });
  }
}

export function setConfigValue(config, key, rawValue) {
  const next = normalizeConfig(config);
  const k = String(key || '').trim();
  const allowed = new Set([...CONFIG_HELP.map(([name]) => name)]);
  if (!allowed.has(k)) {
    throw new KestrelError(`Unknown config key "${key}".`, {
      code: 'BAD_CONFIG_KEY',
      hint: `Valid keys: ${CONFIG_HELP.map(([name]) => name).join(', ')}`,
    });
  }
  const value = coerceConfigValue(k, rawValue);
  if (k === 'provider') {
    next.provider = value;
    // Model, base URL, and keys are provider-specific. Reset them so a stale
    // model id or key from another provider is never sent by accident.
    next.model = '';
    next.baseUrl = '';
    next.apiKey = '';
    next.apiKeyEnv = '';
    next.maxTokensField = '';
  } else if (k === 'permissions.allow') {
    next.permissions = { ...next.permissions, allow: value };
  } else {
    next[k] = value;
  }
  return next;
}

export function getConfigValue(config, key) {
  const k = String(key || '').trim();
  if (k === 'permissions.allow') return config.permissions.allow;
  if (!(k in config) || k === 'permissions') {
    throw new KestrelError(`Unknown config key "${key}".`, {
      code: 'BAD_CONFIG_KEY',
      hint: `Valid keys: ${CONFIG_HELP.map(([name]) => name).join(', ')}`,
    });
  }
  return config[k];
}

export function providerDefaults(id) {
  return PROVIDERS[id] || null;
}

export function configFileDisplay(paths = getPaths()) {
  return path.relative(process.cwd(), paths.configFile) || paths.configFile;
}
