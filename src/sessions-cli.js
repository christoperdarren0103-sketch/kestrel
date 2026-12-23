import { getPaths, KestrelError, relativeTime, displayPath, ensureDir } from './paths.js';
import { SessionStore, exportSessionMarkdown } from './session.js';
import { loadConfig } from './config.js';
import { Painter, shouldUseColor } from './theme.js';
import { renderSessionListLines, renderKeyValueLines } from './ui/render.js';

export const SESSIONS_USAGE = 'Usage: kestrel sessions [list | show <id> | delete <id>]';

function usage(message) {
  return new KestrelError(message, { code: 'USAGE', hint: SESSIONS_USAGE });
}

export async function runSessionsCommand(args = [], { env = process.env, paths = getPaths(env), stdout = process.stdout, color } = {}) {
  const list = [...args];
  let json = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] === '--json') {
      json = true;
      list.splice(i, 1);
    } else if (list[i] === '--no-color') {
      list.splice(i, 1);
      color = false;
    }
  }
  if (json) color = false;
  const action = list[0] || 'list';
  const rest = list.slice(1);
  const write = (line = '') => stdout.write(`${line}\n`);
  const store = new SessionStore({ paths });

  let theme = 'ember';
  try {
    theme = (await loadConfig({ env, paths })).config.theme;
  } catch {
    // fall back to the default theme for display only
  }
  const useColor = color === undefined ? shouldUseColor({ stream: stdout, env }) : Boolean(color);
  const painter = new Painter({ theme, color: useColor && !json });

  if (action === 'list') {
    await ensureDir(paths.sessionsDir);
    const sessions = await store.list();
    if (json) {
      write(
        JSON.stringify(
          sessions.map((s) => ({
            id: s.id,
            title: s.title,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            cwd: s.cwd,
            provider: s.provider,
            model: s.model,
            messageCount: s.messageCount,
          })),
          null,
          2,
        ),
      );
      return 0;
    }
    if (sessions.length === 0) {
      write('No saved sessions yet.');
      write('Sessions are saved automatically after each turn.');
      return 0;
    }
    write('');
    write('  ' + painter.fg('accentStrong', `Saved sessions (${sessions.length})`, { bold: true }));
    write('');
    for (const line of renderSessionListLines({ painter, cols: stdout.columns || 80, sessions, limit: 30 })) write(line);
    write('');
    write('  ' + painter.fg('dim', 'Resume with `kestrel --resume <id>` or `kestrel sessions show <id>`.'));
    write('');
    return 0;
  }

  if (action === 'show') {
    const id = rest[0];
    if (!id) throw usage('Which session? Pass an id (prefixes work).');
    const session = await store.load(id);
    if (json) {
      write(JSON.stringify(session, null, 2));
      return 0;
    }
    const rows = [
      ['id', session.id, 'accent'],
      ['title', session.title, 'text'],
      ['updated', `${relativeTime(session.updatedAt)} (${session.updatedAt})`, 'muted'],
      ['workspace', session.cwd, 'muted'],
      ['model', `${session.provider || '?'} / ${session.model || '?'}`, 'text'],
      ['messages', String(session.messages.length), 'text'],
      ['checkpoints', String(session.checkpoints.length), 'text'],
    ];
    for (const line of renderKeyValueLines({ painter, cols: stdout.columns || 80, title: 'Session', rows })) write(line);
    write('');
    write(exportSessionMarkdown(session).trimEnd());
    write('');
    return 0;
  }

  if (action === 'delete' || action === 'rm') {
    const id = rest[0];
    if (!id) throw usage('Which session? Pass an id (prefixes work).');
    const deleted = await store.delete(id);
    write(`Deleted session ${deleted}.`);
    return 0;
  }

  if (action === 'help' || action === '--help' || action === '-h') {
    write(SESSIONS_USAGE);
    write('');
    write('  list            List saved sessions (default)');
    write('  show <id>       Print a session and its transcript');
    write('  delete <id>     Delete a saved session');
    write('  --json          Machine-readable output for list and show');
    return 0;
  }

  throw usage(`Unknown sessions action "${action}".`);
}
