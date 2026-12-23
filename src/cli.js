import { getPaths, KestrelError } from './paths.js';
import { isProviderId, PROVIDER_ORDER } from './presets.js';
import { Painter, shouldUseColor } from './theme.js';
import { VERSION } from './version.js';
import { runOneShot } from './oneshot.js';
import { runInteractive } from './interactive.js';
import { runSetup } from './setup.js';
import { runDoctor, DOCTOR_USAGE } from './doctor.js';
import { runConfigCommand, CONFIG_USAGE } from './config-cli.js';
import { runSessionsCommand, SESSIONS_USAGE } from './sessions-cli.js';

export const USAGE = `Kestrel — a sharp coding agent for your terminal and your pocket.

Usage:
  kestrel                            Start the interactive session
  kestrel [options] [prompt...]      Run one prompt and exit
  kestrel -p                         Read a prompt from stdin and exit
  kestrel <command> [args]           Run a command

Commands:
  setup                              Configure provider, model, base URL, and API key
  config [show|path|get|set|edit]    Inspect or change configuration
  sessions [list|show|delete]        Manage saved sessions
  doctor                             Check Node, configuration, keys, and folders
  help                               Show this help
  version                            Print the version

Options:
  -p, --print                        One-shot mode: print the answer and exit
      --json                         One-shot JSON output (implies -p)
  -m, --model <name>                 Override the model for this run
      --provider <id>                Override the provider for this run
  -c, --continue                     Resume the most recent session
      --resume <id>                  Resume a saved session by id or unique prefix
      --attach <path>                Attach a file or image (repeatable)
      --plan                         Start in read-only plan mode
  -y, --yes, --yolo                  Approve every tool call without prompting
      --no-color                     Disable ANSI colors
  -h, --help                         Show this help
  -v, --version                      Print the version

Providers (--provider):
  ${PROVIDER_ORDER.join(', ')}

Environment:
  KESTREL_PROVIDER, KESTREL_MODEL, KESTREL_BASE_URL, KESTREL_MAX_TOKENS
  ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY,
  GROQ_API_KEY, KESTREL_API_KEY, KESTREL_HOME, NO_COLOR

Examples:
  kestrel
  kestrel "explain this repo and list the riskiest files"
  git diff | kestrel -p "write a concise commit message"
  kestrel --json -y "add a short description to package.json"
  kestrel --provider ollama --model qwen2.5-coder:7b
  kestrel sessions
`;

const SUBCOMMANDS = new Set(['setup', 'config', 'sessions', 'doctor', 'help', 'version']);

function usageError(message) {
  return new KestrelError(message, { code: 'USAGE', hint: 'Run `kestrel --help` to see usage.' });
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw usageError(`Option ${flag} needs a value.`);
  }
  return value;
}

// Parse arguments for chat runs (interactive and one-shot). Subcommands are
// dispatched before this parser runs.
export function parseArgs(argv = []) {
  const opts = {
    print: false,
    json: false,
    model: '',
    provider: '',
    continue: false,
    resume: '',
    attach: [],
    plan: false,
    yes: false,
    noColor: false,
    help: false,
    version: false,
    positionals: [],
  };
  const args = [...argv];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (endOfOptions) {
      opts.positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (arg === '-p' || arg === '--print') {
      opts.print = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      opts.print = true;
      continue;
    }
    if (arg === '-c' || arg === '--continue') {
      opts.continue = true;
      continue;
    }
    if (arg === '-y' || arg === '--yes' || arg === '--yolo') {
      opts.yes = true;
      continue;
    }
    if (arg === '--plan') {
      opts.plan = true;
      continue;
    }
    if (arg === '--no-color') {
      opts.noColor = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '-v' || arg === '-V' || arg === '--version') {
      opts.version = true;
      continue;
    }
    if (arg === '-m' || arg === '--model') {
      opts.model = takeValue(args, i, arg);
      i++;
      continue;
    }
    if (arg === '--provider') {
      opts.provider = takeValue(args, i, arg).trim().toLowerCase();
      i++;
      continue;
    }
    if (arg === '--resume') {
      opts.resume = takeValue(args, i, arg);
      i++;
      continue;
    }
    if (arg === '--attach') {
      opts.attach.push(takeValue(args, i, arg));
      i++;
      continue;
    }
    if (arg.startsWith('--model=')) {
      opts.model = arg.slice('--model='.length);
      if (!opts.model) throw usageError('Option --model needs a value.');
      continue;
    }
    if (arg.startsWith('--provider=')) {
      opts.provider = arg.slice('--provider='.length).trim().toLowerCase();
      if (!opts.provider) throw usageError('Option --provider needs a value.');
      continue;
    }
    if (arg.startsWith('--resume=')) {
      opts.resume = arg.slice('--resume='.length);
      if (!opts.resume) throw usageError('Option --resume needs a value.');
      continue;
    }
    if (arg.startsWith('--attach=')) {
      const value = arg.slice('--attach='.length);
      if (!value) throw usageError('Option --attach needs a value.');
      opts.attach.push(value);
      continue;
    }
    if (arg.startsWith('-m') && arg.length > 2) {
      opts.model = arg.slice(2);
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw usageError(`Unknown option "${arg}".`);
    }
    opts.positionals.push(arg);
  }
  if (opts.provider && !isProviderId(opts.provider)) {
    throw usageError(`Unknown provider "${opts.provider}". Use one of: ${PROVIDER_ORDER.join(', ')}.`);
  }
  if (opts.continue && opts.resume) {
    throw usageError('Use either --continue or --resume <id>, not both.');
  }
  return opts;
}

async function readStdinText(stdin, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    size += buf.length;
    if (size > limit) {
      throw new KestrelError(`Input on stdin is larger than ${Math.round(limit / (1024 * 1024))} MB.`, {
        code: 'INPUT_TOO_LARGE',
        hint: 'Attach files with --attach or @path instead of piping huge input.',
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trim();
}

function reportError(err, { stderr, env, color }) {
  const useColor = color === undefined ? shouldUseColor({ stream: stderr, env }) : Boolean(color);
  const p = new Painter({ theme: 'ember', color: useColor });
  const message = err && err.message ? err.message : String(err);
  stderr.write(`${p.fg('error', '✗', { bold: true })} ${p.fg('error', message)}\n`);
  if (err && err.hint) stderr.write(`  ${p.fg('info', '→ ')}${p.fg('muted', err.hint)}\n`);
}

function wantsJson(argv) {
  return argv.includes('--json');
}

async function runSubcommand(command, rest, { env, cwd, stdin, stdout, stderr, colorDefault }) {
  if (command === 'help') {
    stdout.write(USAGE + '\n');
    return 0;
  }
  if (command === 'version') {
    stdout.write(VERSION + '\n');
    return 0;
  }
  if (command === 'setup') {
    if (rest.includes('-h') || rest.includes('--help')) {
      stdout.write('Usage: kestrel setup\n\nAsks for a provider, model, base URL (custom providers), and API key,\nthen saves them to the Kestrel config file. Press Enter to keep defaults.\n');
      return 0;
    }
    const extra = rest.filter((r) => r !== '--no-color');
    if (extra.length > 0) throw usageError(`setup takes no arguments (got "${extra[0]}").`);
    await runSetup({ paths: getPaths(env), env, input: stdin, output: stdout });
    return 0;
  }
  if (command === 'doctor') {
    let json = false;
    let noColor = colorDefault === false;
    for (const arg of rest) {
      if (arg === '--json') json = true;
      else if (arg === '--no-color') noColor = true;
      else if (arg === '-h' || arg === '--help') {
        stdout.write(DOCTOR_USAGE + '\n');
        return 0;
      } else {
        throw usageError(`doctor: unknown argument "${arg}".`);
      }
    }
    return runDoctor({ env, paths: getPaths(env), stdout, color: noColor ? false : undefined, json });
  }
  if (command === 'config') {
    const color = colorDefault === false ? false : undefined;
    return runConfigCommand(rest, { env, paths: getPaths(env), stdout, color });
  }
  if (command === 'sessions') {
    const color = colorDefault === false ? false : undefined;
    return runSessionsCommand(rest, { env, paths: getPaths(env), stdout, color });
  }
  throw usageError(`Unknown command "${command}".`);
}

// Main CLI entry. Returns the process exit code.
export async function main(argv = [], io = {}) {
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;

  // Subcommand dispatch only when the command comes first, so prompts and
  // flags keep their normal meaning everywhere else.
  if (argv.length > 0 && SUBCOMMANDS.has(argv[0])) {
    const [command, ...rest] = argv;
    try {
      return await runSubcommand(command, rest, { env, cwd, stdin, stdout, stderr, colorDefault: undefined });
    } catch (err) {
      if (err && err.code === 'SETUP_CANCELLED') {
        reportError(err, { stderr, env });
        return 1;
      }
      // Setup prints errors through the standard reporter too.
      reportError(err, { stderr, env });
      return err && err.code === 'USAGE' ? 2 : 1;
    }
  }

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (wantsJson(argv)) {
      stdout.write(JSON.stringify({ ok: false, error: { message: err.message, code: err.code || 'USAGE' } }) + '\n');
    } else {
      reportError(err, { stderr, env });
    }
    return 2;
  }

  if (opts.help) {
    stdout.write(USAGE + '\n');
    return 0;
  }
  if (opts.version) {
    stdout.write(VERSION + '\n');
    return 0;
  }

  // Decide between interactive and one-shot before reading stdin. A terminal
  // with no prompt is interactive; anything piped, positional, or flagged
  // with -p/--json is one-shot.
  const stdinIsTTY = Boolean(stdin.isTTY);
  const stdoutIsTTY = Boolean(stdout.isTTY);
  let oneShot = opts.print || opts.json || opts.positionals.length > 0 || !stdinIsTTY;

  if (!oneShot) {
    if (!stdinIsTTY || !stdoutIsTTY) {
      if (!stdinIsTTY) {
        oneShot = true;
      } else {
        const err = new KestrelError('Interactive mode needs a terminal on stdin and stdout.', {
          code: 'NO_TTY',
          hint: 'Pipe a prompt or pass one as an argument, for example: kestrel -p "summarize this project".',
        });
        reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
        return 1;
      }
    }
  }

  let prompt = opts.positionals.join(' ').trim();
  if (oneShot) {
    if (!prompt) {
      if (stdinIsTTY) {
        const err = new KestrelError('No prompt provided.', {
          code: 'NO_PROMPT',
          hint: 'Pass a prompt, for example: kestrel -p "summarize this project", or pipe one on stdin.',
        });
        if (opts.json) stdout.write(JSON.stringify({ ok: false, error: { message: err.message, code: err.code } }) + '\n');
        else reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
        return 2;
      }
      try {
        prompt = await readStdinText(stdin);
      } catch (err) {
        if (opts.json) stdout.write(JSON.stringify({ ok: false, error: { message: err.message, code: err.code || 'ERROR' } }) + '\n');
        else reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
        return 1;
      }
    }
    if (!prompt) {
      const err = new KestrelError('No prompt provided.', {
        code: 'NO_PROMPT',
        hint: 'Pipe a prompt on stdin or pass one as an argument.',
      });
      if (opts.json) stdout.write(JSON.stringify({ ok: false, error: { message: err.message, code: err.code } }) + '\n');
      else reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
      return 2;
    }

    const controller = new AbortController();
    let sigints = 0;
    const onSigint = () => {
      sigints += 1;
      if (sigints === 1) controller.abort();
      else process.exit(130);
    };
    process.on('SIGINT', onSigint);
    try {
      return await runOneShot({
        prompt,
        opts,
        env,
        paths: getPaths(env),
        cwd,
        stdout,
        stderr,
        signal: controller.signal,
      });
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
  }

  // Interactive mode requires a real terminal.
  if (!stdinIsTTY || !stdoutIsTTY) {
    const err = new KestrelError('Interactive mode needs a terminal on stdin and stdout.', {
      code: 'NO_TTY',
      hint: 'Run kestrel in a terminal, or pass -p with a prompt for one-shot mode.',
    });
    reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
    return 1;
  }

  try {
    return await runInteractive({
      opts,
      env,
      cwd,
      paths: getPaths(env),
      stdin,
      stdout,
      stderr,
    });
  } catch (err) {
    reportError(err, { stderr, env, color: opts.noColor ? false : undefined });
    return 1;
  }
}

export { SUBCOMMANDS, readStdinText };
