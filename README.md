# Kestrel

A sharp, open-source coding agent for your terminal and your pocket. Bring your own API key.

```
npm install -g kestrel-agent
# or from a local checkout:
npm install -g .
```

## Features

- **Your keys, your models** — Configure Anthropic, OpenAI, OpenRouter, DeepSeek, Groq, Ollama, or any OpenAI-compatible endpoint. Credentials live in your config or environment; Kestrel never phones home.
- **Phone-ready** — Runs on Android via Termux (`pkg install nodejs-lts`). No native addons, no heavy dependencies.
- **Claude Code–style TUI** — Raw-mode inline interface with `/` command palette, streaming Markdown, tool cards, permission prompts, and curated themes.
- **File mentions** — Type `@` to autocomplete paths and attach files/images inline.
- **Plan mode (Shift+Tab)** — Read-only exploration; mutating tools are blocked.
- **Checkpoints & `/undo`** — Content-addressed snapshots before every edit; revert the last turn safely with conflict detection.
- **Project memory** — `/init` generates `KESTREL.md`; `/compact` summarizes long conversations.
- **Session persistence** — `/sessions`, `/resume`, `/export` — pick up where you left off.
- **GitHub-ready** — MIT licensed, conventional commits, CI matrix (Node 20/22/24 on Linux/macOS/Windows), issue/PR templates.

## Quick start

```bash
# Install globally
npm install -g kestrel-agent

# Configure (interactive wizard)
kestrel setup

# Start an interactive session
kestrel

# Or run a one-shot prompt
kestrel "add a README to this project"
```

## Configuration

Kestrel looks for `~/.config/kestrel/config.json` (or `%APPDATA%\kestrel\config.json` on Windows). You can also set values via environment variables or CLI flags.

```json
{
  "provider": "anthropic",
  "model": "claude-sonnet-4-5",
  "apiKeyEnv": "ANTHROPIC_API_KEY",
  "theme": "ember",
  "permissions": { "allow": ["read_file", "grep"] },
  "checkpoints": true
}
```

| Key | Env override | Description |
|-----|--------------|-------------|
| `provider` | `KESTREL_PROVIDER` | `anthropic`, `openai`, `openrouter`, `deepseek`, `groq`, `ollama`, `custom` |
| `model` | `KESTREL_MODEL` | Model ID (empty = provider default) |
| `baseUrl` | `KESTREL_BASE_URL` | API base URL (required for `custom`) |
| `apiKey` | — | Literal key (prefer `apiKeyEnv`) |
| `apiKeyEnv` | — | Env var name holding the key |
| `maxTokens` | `KESTREL_MAX_TOKENS` | Output token limit (default 8192) |
| `theme` | — | `ember`, `tide`, `mono` |
| `permissions.allow` | — | Pre-approved tools or `"all"` |

## Slash commands

| Command | Aliases | Description |
|---------|---------|-------------|
| `/help` | `/h` | Show commands, shortcuts, and tips |
| `/clear` | | Start a fresh conversation |
| `/compact [focus]` | | Summarize the conversation |
| `/model [name]` | | Show or change the model |
| `/provider [id]` | | Show or switch the API provider |
| `/config [set <key> <value>]` | | Inspect or change configuration |
| `/permissions [allow <tool> \| clear]` | `/perms` | Review or pre-approve tools |
| `/plan [on \| off]` | | Toggle read-only plan mode (also Shift+Tab) |
| `/undo [--force]` | | Restore files changed by the last turn |
| `/init` | | Generate a `KESTREL.md` project guide |
| `/sessions` | | List saved sessions |
| `/resume [id]` | | Resume a saved session |
| `/export [path]` | | Export the conversation as Markdown |
| `/status` | | Show session, model, context, and approval info |
| `/quit` | `/exit`, `/q` | Exit Kestrel |

## One-shot mode

```bash
# Read prompt from stdin
cat prompt.txt | kestrel -p

# JSON output for scripting
kestrel --json "list files in src"
# {"ok":true,"text":"...","sessionId":"...","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"inputTokens":123,"outputTokens":45},"durationMs":842,"rounds":1,"toolCalls":1}
```

Exit codes: `0` success, `1` error, `130` interrupted, `2` usage error.

## Subcommands

```bash
kestrel setup                 # Interactive provider/key setup
kestrel config show           # Print effective config
kestrel config get theme      # Get a single value
kestrel config set theme tide # Set a value
kestrel config edit           # Open config in $EDITOR
kestrel sessions list         # List saved sessions
kestrel sessions show <id>    # Show session details
kestrel sessions delete <id>  # Delete a session
kestrel doctor                # Diagnose environment & config
kestrel --version             # Print version
```

## Termux / Android

```bash
pkg install nodejs-lts
npm install -g kestrel-agent
kestrel setup
kestrel
```

Works with Termux:API for clipboard, notifications, and more.

## Development

```bash
git clone https://github.com/yourname/kestrel
cd kestrel
npm install
npm test
npm run check
```

## License

MIT © 2026 Kestrel contributors
