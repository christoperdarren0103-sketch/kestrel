import fsp from 'node:fs/promises';
import path from 'node:path';
import { VERSION } from './version.js';
import { getPaths, ensureDir, isTermux } from './paths.js';
import { loadConfig, resolveSettings, settingsIssue } from './config.js';
import { getTheme, Painter, shouldUseColor } from './theme.js';

export const DOCTOR_USAGE = 'Usage: kestrel doctor [--no-color]';

function check(name, status, detail, hint = '') {
  return { name, status, detail, hint };
}

async function writableDir(dir) {
  try {
    await ensureDir(dir);
    const probe = path.join(dir, `.kestrel-write-test-${process.pid}-${Date.now()}`);
    await fsp.writeFile(probe, 'ok', { mode: 0o600 });
    await fsp.unlink(probe);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

// Collect environment, configuration, and directory checks. Never prints or
// returns secret values; only where a key comes from.
export async function collectDiagnostics({ env = process.env, paths = getPaths(env) } = {}) {
  const checks = [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 20 || (major === 20 && (minor || 0) >= 0);
  checks.push(
    check(
      'Node.js',
      nodeOk ? 'ok' : 'error',
      `v${process.versions.node} on ${process.platform} ${process.arch}${isTermux(env) ? ' (Termux)' : ''}`,
      nodeOk ? '' : 'Kestrel needs Node.js 20 or newer. Install it with `pkg install nodejs-lts` on Termux.',
    ),
  );

  let loaded = null;
  try {
    loaded = await loadConfig({ env, paths });
    checks.push(
      check(
        'Config file',
        loaded.exists ? 'ok' : 'warn',
        loaded.exists ? paths.configFile : `${paths.configFile} (not created yet)`,
        loaded.exists ? '' : 'Run `kestrel setup` to create one.',
      ),
    );
  } catch (err) {
    checks.push(
      check('Config file', 'error', err && err.message ? err.message : String(err), err && err.hint ? err.hint : 'Fix the JSON in the config file or run `kestrel setup`.'),
    );
  }

  let settings = null;
  if (loaded) {
    try {
      settings = resolveSettings(loaded.config, { env });
      checks.push(check('Provider', 'ok', `${settings.preset.label} (${settings.provider})`));
    } catch (err) {
      checks.push(check('Provider', 'error', err && err.message ? err.message : String(err), err && err.hint ? err.hint : 'Run `kestrel config set provider <id>`.'));
    }
  }

  if (settings) {
    const preset = settings.preset;
    if (settings.baseUrl && /^https?:\/\//i.test(settings.baseUrl)) {
      checks.push(check('Base URL', 'ok', settings.baseUrl));
    } else if (!settings.baseUrl) {
      checks.push(
        check('Base URL', 'error', 'not set', 'For a custom provider, set it with `kestrel config set baseUrl <url>` (include /v1).'),
      );
    } else {
      checks.push(check('Base URL', 'error', `invalid: ${settings.baseUrl}`, 'The base URL must start with http:// or https://.'));
    }

    checks.push(
      settings.model
        ? check('Model', 'ok', settings.model)
        : check('Model', 'error', 'not set', 'Run `kestrel setup` or `kestrel config set model <name>`.'),
    );

    const envName = settings.apiKeyEnvName || preset.apiKeyEnv;
    if (settings.apiKey) {
      const where =
        settings.apiKeySource === 'config'
          ? 'saved in config'
          : `from $${envName || 'environment'}`;
      checks.push(check('API key', 'ok', where));
    } else if (preset.requiresKey) {
      checks.push(
        check(
          'API key',
          'error',
          'missing',
          `Set ${envName} in your shell or run \`kestrel setup\` to save a key.`,
        ),
      );
    } else {
      checks.push(check('API key', 'ok', 'not required for this provider'));
    }

    const issue = settingsIssue(settings);
    checks.push(
      issue
        ? check('Configuration', 'error', issue.message, issue.hint || '')
        : check('Configuration', 'ok', 'ready to chat'),
    );

    const allow = settings.permissions.allow;
    checks.push(
      check(
        'Tool approvals',
        'ok',
        allow.length === 0
          ? 'ask before every write, shell command, and outside read'
          : allow.includes('all')
            ? 'all tools pre-approved (no prompts)'
            : `pre-approved: ${allow.join(', ')}`,
      ),
    );
    checks.push(
      check(
        'Checkpoints',
        'ok',
        settings.checkpoints ? 'enabled (/undo restores file edits)' : 'disabled',
      ),
    );
    checks.push(check('Theme', 'ok', `${settings.theme} — ${getTheme(settings.theme).label}`));
  }

  const configDirCheck = await writableDir(paths.configDir);
  checks.push(
    configDirCheck.ok
      ? check('Config directory', 'ok', paths.configDir)
      : check('Config directory', 'error', `${paths.configDir}: ${configDirCheck.error}`, 'Check folder permissions or set KESTREL_HOME to a writable folder.'),
  );
  const dataDirCheck = await writableDir(paths.dataDir);
  checks.push(
    dataDirCheck.ok
      ? check('Data directory', 'ok', paths.dataDir)
      : check('Data directory', 'error', `${paths.dataDir}: ${dataDirCheck.error}`, 'Check folder permissions or set KESTREL_HOME to a writable folder.'),
  );
  checks.push(
    check(
      'Terminal',
      'ok',
      process.stdout.isTTY
        ? `interactive (${process.stdout.columns || 80}x${process.stdout.rows || 24}, ${process.env.TERM || 'unknown terminal'})`
        : 'not a TTY (one-shot and piped input work)',
    ),
  );

  return { checks, config: loaded ? loaded.config : null, configExists: Boolean(loaded && loaded.exists), settings, paths };
}

export function formatDiagnostics({ checks, settings, paths }, { painter = null } = {}) {
  const lines = [];
  const paint = painter || { fg: (_c, t) => t };
  lines.push('  ' + paint.fg('accentStrong', '◆ Kestrel doctor', { bold: true }));
  lines.push('  ' + paint.fg('dim', `v${VERSION} · ${paths.configFile}`));
  lines.push('');
  const labelW = checks.reduce((m, c) => Math.max(m, c.name.length), 0);
  for (const c of checks) {
    const glyph = c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✗';
    const tone = c.status === 'ok' ? 'success' : c.status === 'warn' ? 'warning' : 'error';
    lines.push(
      `  ${paint.fg(tone, glyph, { bold: true })} ${paint.fg('text', c.name.padEnd(labelW))}  ${paint.fg(c.status === 'error' ? 'error' : 'muted', c.detail)}`,
    );
    if (c.hint) lines.push(`    ${' '.repeat(labelW)}  ${paint.fg('info', '→ ')}${paint.fg('muted', c.hint)}`);
  }
  const errors = checks.filter((c) => c.status === 'error').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  lines.push('');
  if (errors === 0 && warnings === 0) {
    lines.push('  ' + paint.fg('success', 'All checks passed.'));
  } else if (errors === 0) {
    lines.push('  ' + paint.fg('warning', `${warnings} warning${warnings === 1 ? '' : 's'}, no errors.`));
  } else {
    lines.push(
      '  ' +
        paint.fg('error', `${errors} error${errors === 1 ? '' : 's'}`) +
        (warnings ? paint.fg('muted', `, ${warnings} warning${warnings === 1 ? '' : 's'}`) : '') +
        '. Fix the items marked ✗, then run doctor again.',
    );
  }
  lines.push('');
  return lines;
}

export async function runDoctor({
  env = process.env,
  paths = getPaths(env),
  stdout = process.stdout,
  color,
  json = false,
} = {}) {
  const report = await collectDiagnostics({ env, paths });
  const errors = report.checks.filter((c) => c.status === 'error').length;
  if (json) {
    stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const useColor = color === undefined ? shouldUseColor({ stream: stdout, env }) : Boolean(color);
    const theme = report.settings ? report.settings.theme : 'ember';
    const painter = new Painter({ theme, color: useColor });
    for (const line of formatDiagnostics(report, { painter })) stdout.write(line + '\n');
  }
  return errors > 0 ? 1 : 0;
}
