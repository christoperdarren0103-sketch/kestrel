# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-23

### Added
- Initial release of Kestrel, a sharp open-source coding agent.
- Multi-provider support: Anthropic (native Messages API), OpenAI, OpenRouter, DeepSeek, Groq, Ollama, and custom OpenAI-compatible endpoints.
- All credentials user-controlled via config file, environment variables, or CLI flags.
- Terminal UI with raw-mode inline interface:
  - `/` command palette with arrow/Tab/Enter navigation
  - Streaming Markdown rendering with syntax highlighting
  - Tool cards with diff previews and permission prompts
  - Three curated themes: `ember`, `tide`, `mono`
  - `@` file/image autocomplete and attachment
  - Interrupt handling (Esc/Ctrl+C)
- Slash commands: `/help`, `/clear`, `/compact`, `/model`, `/provider`, `/config`, `/permissions`, `/plan`, `/undo`, `/init`, `/sessions`, `/resume`, `/export`, `/status`, `/quit`
- File system tools with explicit permission model:
  - `read_file`, `list_files`, `grep` (auto-approved inside workspace)
  - `write_file`, `edit_file`, `run_command` (prompt unless pre-approved)
  - Plan mode (Shift+Tab) blocks all mutating tools
- Checkpoint system with content-addressed blobs (5 MB limit):
  - Automatic snapshots before every edit
  - `/undo [--force]` with conflict detection
  - Never reverts shell side effects
- Session persistence:
  - `/sessions`, `/resume`, `/export` (Markdown)
  - Resume adopts session's working directory when it exists
- Project memory:
  - `/init` generates `KESTREL.md` with checkpoint
  - `/compact` summarizes conversation with LLM
- One-shot mode for scripting:
  - Plain output (final text only)
  - `--json` for structured output
  - Stdin prompt with `-p`
- Subcommands: `setup`, `config`, `sessions`, `doctor`, `help`, `version`
- Zero runtime dependencies — pure Node.js ESM, Node ≥ 20
- Works on Termux (Android) with `pkg install nodejs-lts`
- Comprehensive test suite (130+ tests) using `node:test`
- GitHub-ready: MIT license, CI matrix (Node 20/22/24 on Ubuntu/Windows/macOS), issue/PR templates

### Security
- No telemetry, no background network requests
- API keys never logged or sent anywhere except the configured provider
- `doctor` command redacts secrets in output

## [Unreleased]

### Planned
- Plugin system for custom tools
- Web search tool
- Improved diff rendering in TUI
- Better Windows terminal compatibility
- Shell completion scripts (bash, zsh, fish, PowerShell)
