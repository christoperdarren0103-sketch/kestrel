import { loadConfig, resolveSettings, settingsIssue } from './config.js';
import { createProvider } from './providers/index.js';
import { CheckpointManager } from './checkpoints.js';
import { SessionStore } from './session.js';
import { startSession } from './session-start.js';
import { runSetup } from './setup.js';
import { Painter, shouldUseColor } from './theme.js';
import { TerminalUI } from './ui/terminal.js';
import { renderErrorLines } from './ui/render.js';
import { InteractiveApp } from './app.js';

// Start the interactive TUI. Runs the setup wizard first when the provider
// configuration is not usable yet (for example on a fresh install).
export async function runInteractive({
  opts = {},
  env = process.env,
  cwd = process.cwd(),
  paths,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let loaded = await loadConfig({ env, paths });
  let config = loaded.config;
  const cliProvider = opts.provider || '';
  const cliModel = opts.model || '';

  const resolve = () =>
    resolveSettings(config, {
      env,
      provider: cliProvider || undefined,
      model: cliModel || undefined,
    });

  let settings = resolve();
  let issue = settingsIssue(settings);

  if (issue) {
    const color = opts.noColor ? false : shouldUseColor({ stream: stdout, env });
    let theme = 'ember';
    try {
      theme = settings.theme || 'ember';
    } catch {
      // ignore
    }
    const p = new Painter({ theme, color });
    stdout.write('\n  ' + p.fg('accentStrong', '◆ Kestrel', { bold: true }) + '\n\n');
    for (const line of renderErrorLines({ painter: p, error: issue, cols: stdout.columns || 80 })) {
      stdout.write('  ' + line.trimStart() + '\n');
    }
    stdout.write('\n');
    stdout.write('  ' + p.fg('text', 'Kestrel needs a provider before it can chat. Let’s set one up.') + '\n');
    await runSetup({ paths, env, input: stdin, output: stdout, existing: config });
    loaded = await loadConfig({ env, paths });
    config = loaded.config;
    settings = resolve();
    issue = settingsIssue(settings);
    if (issue) {
      const err = issue;
      stderr.write(`\nError: ${err.message}\n`);
      if (err.hint) stderr.write(`Hint: ${err.hint}\n`);
      if (env.KESTREL_PROVIDER || env.KESTREL_MODEL || env.KESTREL_BASE_URL) {
        stderr.write('Note: KESTREL_PROVIDER, KESTREL_MODEL, and KESTREL_BASE_URL override the config file. Check those environment variables.\n');
      }
      return 1;
    }
  }

  const store = new SessionStore({ paths });
  const started = await startSession({
    store,
    cwd,
    provider: settings.provider,
    model: settings.model,
    resumeId: opts.resume || null,
    continueLatest: Boolean(opts.continue),
  });
  const session = started.session;
  cwd = started.cwd;
  session.provider = settings.provider;
  session.model = settings.model;

  const checkpoints = new CheckpointManager({
    blobsDir: paths.blobsDir,
    enabled: settings.checkpoints,
  });
  // Validate the provider settings before entering raw mode; InteractiveApp
  // constructs the real provider instance from the same settings.
  try {
    createProvider(settings);
  } catch (err) {
    stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
    return 1;
  }

  const colorEnabled = opts.noColor ? false : shouldUseColor({ stream: stdout, env });
  const painter = new Painter({ theme: settings.theme, color: colorEnabled });
  const ui = new TerminalUI({ stdin, stdout, painter });
  const app = new InteractiveApp({
    config,
    settings,
    session,
    cwd,
    paths,
    env,
    store,
    checkpoints,
    ui,
    painter,
    colorEnabled,
    autoApprove: Boolean(opts.yes),
    planMode: Boolean(opts.plan),
    cliModel,
    cliProvider,
    attach: Array.isArray(opts.attach) ? opts.attach : [],
    resumed: started.resumed,
    startNotices: started.notices,
  });
  return app.run();
}
