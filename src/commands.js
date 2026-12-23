// Slash command registry. Handlers live in the interactive app and CLI modules;
// this file stays dependency-free so the prompt menu and tests can share it.

export const COMMANDS = [
  {
    name: 'help',
    aliases: ['h'],
    args: '',
    description: 'Show commands, shortcuts, and tips',
  },
  {
    name: 'clear',
    aliases: [],
    args: '',
    description: 'Start a fresh conversation (old sessions stay saved)',
  },
  {
    name: 'compact',
    aliases: [],
    args: '[focus]',
    description: 'Summarize the conversation to free context',
  },
  {
    name: 'model',
    aliases: [],
    args: '[name]',
    description: 'Show or change the model',
  },
  {
    name: 'provider',
    aliases: [],
    args: '[id]',
    description: 'Show or switch the API provider',
  },
  {
    name: 'config',
    aliases: [],
    args: '[set <key> <value>]',
    description: 'Show or change configuration',
  },
  {
    name: 'permissions',
    aliases: ['perms'],
    args: '[allow <tool>|clear]',
    description: 'Review or pre-approve tools',
  },
  {
    name: 'plan',
    aliases: [],
    args: '[on|off]',
    description: 'Toggle read-only plan mode (also Shift+Tab)',
  },
  {
    name: 'undo',
    aliases: [],
    args: '[--force]',
    description: 'Restore files changed by the last turn',
  },
  {
    name: 'init',
    aliases: [],
    args: '',
    description: 'Generate a KESTREL.md project guide',
  },
  {
    name: 'sessions',
    aliases: [],
    args: '',
    description: 'List saved sessions',
  },
  {
    name: 'resume',
    aliases: [],
    args: '[id]',
    description: 'Resume a saved session',
  },
  {
    name: 'export',
    aliases: [],
    args: '[path]',
    description: 'Export the conversation as Markdown',
  },
  {
    name: 'status',
    aliases: [],
    args: '',
    description: 'Show session, model, context, and approval info',
  },
  {
    name: 'quit',
    aliases: ['exit', 'q'],
    args: '',
    description: 'Exit Kestrel',
  },
];

export function commandLabel(cmd) {
  return `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}`;
}

export function findCommand(input) {
  const q = String(input ?? '')
    .trim()
    .replace(/^\//, '')
    .toLowerCase();
  if (!q) return null;
  for (const cmd of COMMANDS) {
    if (cmd.name === q || cmd.aliases.includes(q)) return cmd;
  }
  return null;
}

// Rank commands for the slash menu. Prefix matches on the name come first,
// followed by other name matches, aliases, and description matches. Ties keep
// registry order.
export function filterCommands(query, commands = COMMANDS) {
  const q = String(query ?? '').trim().toLowerCase();
  if (q === '') return commands.slice();
  const scored = [];
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    let score = Infinity;
    const name = cmd.name.toLowerCase();
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 10 + (name.length - q.length) * 0.1;
    else if (cmd.aliases.some((a) => a === q)) score = 19;
    else if (name.includes(q)) score = 20 + name.indexOf(q);
    else if (cmd.aliases.some((a) => a.startsWith(q))) score = 30;
    else if (cmd.aliases.some((a) => a.includes(q))) score = 40;
    else if (cmd.description.toLowerCase().includes(q)) score = 60 + i * 0.01;
    if (Number.isFinite(score)) scored.push({ cmd, score, i });
  }
  scored.sort((a, b) => a.score - b.score || a.i - b.i);
  return scored.map((s) => s.cmd);
}

// Split raw text after a slash command into its canonical command and argument
// string. Returns null when the command is unknown.
export function parseCommandLine(text) {
  const raw = String(text ?? '').trim();
  if (!raw.startsWith('/')) return null;
  const match = raw.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const cmd = findCommand(match[1]);
  if (!cmd) return null;
  return { command: cmd, args: (match[2] || '').trim(), raw };
}
