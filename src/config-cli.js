import fsp from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { getPaths, KestrelError, atomicWrite, ensureDir, displayPath } from './paths.js';
import {
  loadConfig,
  saveConfig,
  normalizeConfig,
  redactConfig,
  setConfigValue,
  getConfigValue,
  CONFIG_HELP,
} from './config.js';
import { Painter, shouldUseColor } from './theme.js';

export const CONFIG_USAGE = 'Usage: kestrel config [show | path | get <key> | set <key> <value> | edit]';

function usage(message) {
  return new KestrelError(message, { code: 'USAGE', hint: CONFIG_USAGE });
}

function formatValue(key, value) {
  if (Array.isArray(value)) return value.length ? value.join(', ') : '(none)';
  if (value === null || value === undefined || value === '') return '(empty)';
  if (key === 'apiKey') return '••••••••';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function makePainter(config, stdout, noColor) {
  const theme = config && config.theme ? config.theme : 'ember';
  const color = noColor ? false : shouldUseColor({ stream: stdout });
  return new Painter({ theme, color });
}

export async function runConfigCommand(args = [], { env = process.env, paths = getPaths(env), stdout = process.stdout, color } = {}) {
  const list = [...args];
  if (list.includes('--no-color')) {
    list.splice(list.indexOf('--no-color'), 1);
    color = false;
  }
  const action = list[0] || 'show';
  const rest = list.slice(1);
  const write = (line = '') => stdout.write(`${line}\n`);

  if (action === 'path') {
    write(paths.configFile);
    return 0;
  }

  if (action === 'show') {
    const { config, exists } = await loadConfig({ env, paths });
    write(`# ${paths.configFile}${exists ? '' : ' (defaults; file not created yet)'}`);
    write(JSON.stringify(redactConfig(config), null, 2));
    return 0;
  }

  if (action === 'get') {
    const key = rest[0];
    if (!key) throw usage('Missing config key.');
    const { config } = await loadConfig({ env, paths });
    const value = getConfigValue(config, key);
    const formatted = key === 'apiKey' ? (value ? '•••••••• (hidden)' : '(empty)') : formatValue(key, value);
    write(formatted);
    return 0;
  }

  if (action === 'set') {
    const key = rest[0];
    if (!key || rest.length < 2) throw usage('Usage: kestrel config set <key> <value>');
    const rawValue = rest.slice(1).join(' ');
    const { config } = await loadConfig({ env, paths });
    const next = setConfigValue(config, key, rawValue); // validates before saving
    const saved = await saveConfig(next, { paths, compact: true });
    const shown = key === 'apiKey' ? (rawValue ? '••••••••' : '(empty)') : formatValue(key, getConfigValue(saved, key));
    write(`${key} = ${shown}`);
    if (key === 'provider') {
      write('Provider changed; model, base URL, and key settings were reset to that provider\'s defaults.');
    }
    return 0;
  }

  if (action === 'edit') {
    let { exists } = await loadConfig({ env, paths });
    if (!exists) {
      await ensureDir(paths.configDir);
      await atomicWrite(paths.configFile, '{}\n', { mode: 0o600 });
      exists = true;
    }
    const editor = env.KESTREL_EDITOR || env.VISUAL || env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
    const quoted =
      process.platform === 'win32'
        ? `"${paths.configFile}"`
        : `'${paths.configFile.replace(/'/g, `'\\''`)}'`;
    const result = spawnSync(`${editor} ${quoted}`, { stdio: 'inherit', shell: true });
    if (result.error) {
      throw new KestrelError(`Could not start editor "${editor}": ${result.error.message}`, {
        code: 'EDITOR_FAILED',
        hint: 'Set EDITOR or VISUAL to an editor that is on your PATH.',
      });
    }
    if (result.status !== 0) {
      throw new KestrelError(`Editor exited with status ${result.status}. Config was not re-validated.`, {
        code: 'EDITOR_FAILED',
      });
    }
    const loaded = await loadConfig({ env, paths });
    if (!loaded.exists) {
      write(`Config file was removed: ${paths.configFile}`);
      return 0;
    }
    write(`Config valid: ${paths.configFile}`);
    return 0;
  }

  if (action === 'help' || action === '--help' || action === '-h') {
    write(CONFIG_USAGE);
    write('');
    write('Keys:');
    const width = CONFIG_HELP.reduce((m, [k]) => Math.max(m, k.length), 0);
    for (const [key, desc] of CONFIG_HELP) write(`  ${key.padEnd(width)}  ${desc}`);
    return 0;
  }

  throw usage(`Unknown config action "${action}".`);
}

export { makePainter };
