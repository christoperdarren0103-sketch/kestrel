import readline from 'node:readline';
import { Writable } from 'node:stream';
import { getPaths, KestrelError } from './paths.js';
import { loadConfig, normalizeConfig, saveConfig, resolveApiKey } from './config.js';
import { PROVIDER_ORDER, getPreset, listProviders } from './presets.js';

const CANCEL = Symbol('setup.cancel');

function cancelledError() {
  return new KestrelError('Setup cancelled.', {
    code: 'SETUP_CANCELLED',
    hint: 'Run `kestrel setup` again when you are ready.',
  });
}

// A line reader that keeps working with piped input: every line readline emits
// is queued, so closing never happens between questions and no buffered answer
// is lost. Resolves with CANCEL on Ctrl+C or end-of-input.
class LinePrompter {
  constructor(input, output) {
    this.output = output;
    this.lines = [];
    this.waiters = [];
    this.closed = false;
    this.cancelled = false;
    this.rl = readline.createInterface({
      input,
      output,
      terminal: Boolean(input.isTTY && output.isTTY),
    });
    this.rl.on('line', (line) => {
      if (this.waiters.length > 0) this.waiters.shift().resolve(line);
      else this.lines.push(line);
    });
    this.rl.on('SIGINT', () => {
      this.cancelled = true;
      this._flushCancel();
    });
    this.rl.on('close', () => {
      this.closed = true;
      this._flushCancel();
    });
  }

  _flushCancel() {
    while (this.waiters.length > 0) this.waiters.shift().resolve(CANCEL);
  }

  ask(query) {
    this.output.write(query);
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift());
    if (this.cancelled || this.closed) return Promise.resolve(CANCEL);
    return new Promise((resolve) => {
      this.waiters.push({ resolve });
    });
  }

  close() {
    if (this.closed) {
      this.closed = true;
      return;
    }
    this.closed = true;
    try {
      this.rl.close();
    } catch {
      // ignore
    }
  }
}

// Ask for a secret without echoing it. Readline still handles line editing,
// cursor keys and pasting; its echo goes to a muted stream.
async function askHidden(input, output, query) {
  output.write(query);
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  muted.columns = 80;
  muted.rows = 24;
  muted.isTTY = Boolean(output.isTTY);
  const rl = readline.createInterface({
    input,
    output: muted,
    terminal: Boolean(input.isTTY),
  });
  try {
    const answer = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        rl.removeListener('SIGINT', onSigint);
        rl.removeListener('close', onClose);
        resolve(value);
      };
      const onSigint = () => finish(CANCEL);
      const onClose = () => finish(CANCEL);
      rl.once('SIGINT', onSigint);
      rl.once('close', onClose);
      rl.question('', (value) => finish(value));
    });
    output.write('\n');
    return answer;
  } finally {
    try {
      rl.close();
    } catch {
      // ignore
    }
  }
}

function parseProviderChoice(raw, fallback) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === '') return fallback;
  if (/^\d+$/.test(value)) {
    const idx = Number(value) - 1;
    if (idx >= 0 && idx < PROVIDER_ORDER.length) return PROVIDER_ORDER[idx];
    return null;
  }
  return PROVIDER_ORDER.includes(value) ? value : null;
}

function normalizeUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

// Interactive setup wizard. Works over a real TTY (with hidden key entry) and
// with piped answers (one per line: provider, model, baseUrl for custom, key).
export async function runSetup({
  paths = getPaths(),
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  existing = null,
  header = true,
} = {}) {
  const write = (line = '') => output.write(`${line}\n`);
  let current;
  if (existing) current = normalizeConfig(existing);
  else current = (await loadConfig({ env, paths })).config;

  write('');
  write('Kestrel setup');
  write(`Config file: ${paths.configFile}`);
  write('Answers in [brackets] are used when you press Enter.');
  write('');

  const rl = new LinePrompter(input, output);
  let providerId;
  let model;
  let baseUrl;
  try {
    write('Provider');
    PROVIDER_ORDER.forEach((id, i) => {
      const preset = getPreset(id);
      const mark = id === current.provider ? ' *' : '';
      write(`  ${i + 1}. ${id.padEnd(10)} ${preset.label}${mark} — ${preset.description}`);
    });
    const providerDefault = PROVIDER_ORDER.indexOf(current.provider) + 1;
    while (true) {
      const answer = await rl.ask(`Provider [${providerDefault} ${current.provider}]: `);
      if (answer === CANCEL) throw cancelledError();
      const parsed = parseProviderChoice(answer, current.provider);
      if (parsed) {
        providerId = parsed;
        break;
      }
      write(`Choose 1-${PROVIDER_ORDER.length} or a provider id (${PROVIDER_ORDER.join(', ')}).`);
    }
    const preset = getPreset(providerId);
    const sameProvider = providerId === current.provider;

    const modelDefault = sameProvider ? current.model || preset.defaultModel : preset.defaultModel;
    while (true) {
      const answer = await rl.ask(`Model${modelDefault ? ` [${modelDefault}]` : ''}: `);
      if (answer === CANCEL) throw cancelledError();
      const value = String(answer).trim();
      model = value || modelDefault;
      if (model) break;
      write('Enter a model name for this provider.');
    }

    if (providerId === 'custom') {
      const urlDefault = sameProvider ? current.baseUrl : '';
      while (true) {
        const answer = await rl.ask(`Base URL${urlDefault ? ` [${urlDefault}]` : ''}: `);
        if (answer === CANCEL) throw cancelledError();
        const value = normalizeUrl(answer) || urlDefault;
        if (!value) {
          write('A custom provider needs a base URL (for example http://localhost:8000/v1).');
          continue;
        }
        if (!/^https?:\/\//i.test(value)) {
          write('The base URL must start with http:// or https://.');
          continue;
        }
        baseUrl = value;
        break;
      }
    }
  } catch (err) {
    rl.close();
    throw err;
  }

  const preset = getPreset(providerId);
  const sameProvider = providerId === current.provider;
  const envName = preset.apiKeyEnv;

  // Keys: ask for one whenever the provider needs (or may use) a key. On a TTY
  // the line editor is closed and the key is read without echo. With piped
  // input we keep the same reader so buffered lines are not lost.
  let keyAnswer;
  if (preset.requiresKey || providerId === 'custom') {
    const hasSaved = Boolean(sameProvider && current.apiKey);
    const hasEnv = Boolean(envName && env[envName]);
    let label;
    if (hasSaved) label = 'API key (leave blank to keep the saved key): ';
    else if (hasEnv) label = `API key (leave blank to use $${envName}): `;
    else if (preset.requiresKey) label = 'API key: ';
    else label = 'API key (optional, press Enter to skip): ';
    if (input.isTTY) {
      rl.close();
      keyAnswer = await askHidden(input, output, label);
    } else {
      keyAnswer = await rl.ask(label);
    }
  }
  rl.close();
  if (keyAnswer === CANCEL) throw cancelledError();

  const next = {
    ...current,
    permissions: { allow: [...current.permissions.allow] },
  };
  if (!sameProvider) {
    // Provider-specific values never carry over to a different provider.
    next.apiKey = '';
    next.apiKeyEnv = '';
    next.baseUrl = '';
    next.maxTokensField = '';
  }
  next.provider = providerId;
  next.model = model;
  if (providerId === 'custom') next.baseUrl = baseUrl;
  if (keyAnswer !== undefined) {
    const trimmed = String(keyAnswer).trim();
    if (trimmed) next.apiKey = trimmed;
  }

  const saved = await saveConfig(next, { paths, compact: true });
  const keyInfo = resolveApiKey(saved, preset, env);
  let keyLine;
  if (keyInfo.source === 'config') keyLine = 'saved in config';
  else if (keyInfo.source === 'env') keyLine = `from $${keyInfo.envName}`;
  else if (preset.requiresKey) keyLine = 'not set yet';
  else keyLine = 'not required';

  write('');
  write(`Saved ${paths.configFile}`);
  write(`  Provider  ${preset.label} (${saved.provider})`);
  write(`  Model     ${saved.model}`);
  write(`  Base URL  ${saved.baseUrl || preset.baseUrl}`);
  write(`  API key   ${keyLine}`);
  write('');
  if (preset.requiresKey && !keyInfo.key) {
    write(`Add a key with \`kestrel config set apiKey ...\` or export ${envName}, then run kestrel.`);
  } else {
    write('Ready. Run `kestrel` in a project folder to start.');
  }
  write('');
  return saved;
}
