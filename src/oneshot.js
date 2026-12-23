import { getPaths } from './paths.js';
import { loadConfig, resolveSettings, settingsIssue } from './config.js';
import { createProvider } from './providers/index.js';
import { isAbortError } from './providers/http.js';
import { CheckpointManager } from './checkpoints.js';
import { SessionStore } from './session.js';
import { startSession } from './session-start.js';
import { buildUserMessage } from './mentions.js';
import { Agent } from './agent.js';

function writeStderr(stderr, line) {
  try {
    stderr.write(line + '\n');
  } catch {
    // ignore closed stderr
  }
}

// Run a single prompt without the interactive UI. Plain output is only the
// final assistant text; --json emits exactly one JSON object on stdout.
export async function runOneShot({
  prompt,
  opts = {},
  env = process.env,
  paths = getPaths(env),
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  signal = null,
}) {
  const json = Boolean(opts.json);
  let config = null;
  let settings = null;
  let session = null;
  let store = null;

  try {
    const loaded = await loadConfig({ env, paths });
    config = loaded.config;
    settings = resolveSettings(config, { env, model: opts.model, provider: opts.provider });
    const issue = settingsIssue(settings);
    if (issue) throw issue;

    store = new SessionStore({ paths });
    const started = await startSession({
      store,
      cwd,
      provider: settings.provider,
      model: settings.model,
      resumeId: opts.resume || null,
      continueLatest: Boolean(opts.continue),
    });
    session = started.session;
    cwd = started.cwd;
    session.provider = settings.provider;
    session.model = settings.model;
    if (!json) {
      for (const n of started.notices) writeStderr(stderr, `${n.level === 'warning' ? 'Warning' : 'Note'}: ${n.text}`);
    }

    const extraAttachments = Array.isArray(opts.attach) ? opts.attach : [];
    const { blocks, skipped } = await buildUserMessage(prompt, { cwd, extraAttachments });
    if (!json) {
      for (const s of skipped) writeStderr(stderr, `Warning: attachment skipped: ${s.display} (${s.reason})`);
    }

    const checkpoints = new CheckpointManager({
      blobsDir: paths.blobsDir,
      enabled: settings.checkpoints,
    });
    const provider = createProvider(settings);
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const hooks = {
      onNotice: ({ level, text }) => {
        if (!json) writeStderr(stderr, `${level === 'error' ? 'Error' : level === 'info' ? 'Note' : 'Warning'}: ${text}`);
      },
      onRetry: ({ attempt, maxRetries, delayMs, error }) => {
        if (!json) {
          const wait = Math.max(0, Math.round(delayMs)) / 1000;
          const why = error && error.message ? `: ${error.message}` : '';
          writeStderr(stderr, `Retrying (${attempt}/${maxRetries}) in ${wait}s${why}`);
        }
      },
    };

    const agent = new Agent({
      settings,
      config,
      provider,
      cwd,
      session,
      checkpoints,
      hooks,
      autoApprove: Boolean(opts.yes),
      planMode: Boolean(opts.plan),
    });

    let summary;
    try {
      summary = await agent.runTurn(blocks, { signal: controller.signal });
    } finally {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }

    session.provider = settings.provider;
    session.model = settings.model;
    await store.save(session);

    const toolCalls = (summary.toolCalls || []).map((c) => ({
      name: c.name,
      input: c.input || {},
      ok: Boolean(c.ok),
      denied: Boolean(c.denied),
      ...(c.error ? { error: c.error } : {}),
    }));
    const result = {
      ok: true,
      text: summary.finalText || '',
      sessionId: session.id,
      provider: settings.provider,
      model: settings.model,
      usage: {
        inputTokens: Number(summary.usage && summary.usage.inputTokens) || 0,
        outputTokens: Number(summary.usage && summary.usage.outputTokens) || 0,
      },
      durationMs: summary.durationMs,
      rounds: summary.rounds,
      toolCalls,
    };

    if (json) {
      stdout.write(JSON.stringify(result) + '\n');
    } else if (result.text) {
      stdout.write(result.text.replace(/\n+$/, '') + '\n');
    }
    return 0;
  } catch (err) {
    const externalAbort = Boolean(signal && signal.aborted);
    const aborted = isAbortError(err) || (err && err.code === 'ABORTED') || externalAbort;
    const message = aborted
      ? (err && err.message && isAbortError(err) ? err.message : 'Interrupted')
      : err && err.message
        ? err.message
        : String(err);
    const error = {
      message,
      code: aborted ? 'ABORTED' : (err && err.code) || 'ERROR',
    };
    if (session && store && (session.messages.length > 0 || session.checkpoints.length > 0)) {
      try {
        if (settings) {
          session.provider = settings.provider;
          session.model = settings.model;
        }
        await store.save(session);
      } catch {
        // Saving is best effort on the failure path.
      }
    }
    if (json) {
      stdout.write(JSON.stringify({ ok: false, error }) + '\n');
    } else {
      writeStderr(stderr, `Error: ${error.message}`);
      if (!aborted && err && err.hint) writeStderr(stderr, `Hint: ${err.hint}`);
    }
    return aborted ? 130 : 1;
  }
}
