# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| 0.1.x   | ✓ |

## Reporting a vulnerability

Please do **not** file a public issue for security vulnerabilities. Instead, email **security@kestrel.example** (replace with actual contact) with:

- A description of the vulnerability
- Steps to reproduce
- Potential impact
- Any suggested fix

We will acknowledge receipt within 48 hours and provide a timeline for a fix.

## Security considerations

Kestrel is a coding agent that executes shell commands and reads/writes files. By design:

- **User-controlled credentials** — API keys are provided by you via config, environment, or CLI. Kestrel never generates, stores, or transmits keys on its own.
- **No telemetry** — Kestrel does not collect usage data, crash reports, or any telemetry.
- **No auto-update** — Kestrel does not check for or install updates automatically.
- **Explicit permissions** — Mutating tools (`write_file`, `edit_file`, `run_command`) require interactive approval unless pre-approved in config.
- **Sandboxed by OS** — Kestrel runs with your user privileges. It cannot escape OS permission boundaries.

## Best practices for users

- Store API keys in environment variables (`ANTHROPIC_API_KEY`, etc.) rather than config files.
- Use `apiKeyEnv` in config to reference the env var name.
- Review `permissions.allow` — only pre-approve tools you trust.
- Run `kestrel doctor` periodically to verify your configuration.
- On shared machines, restrict config file permissions (`chmod 600 ~/.config/kestrel/config.json`).

## Dependency security

Kestrel has **zero runtime dependencies**. All code is in `src/` and `bin/`. Development dependencies (test runners, linters) are not bundled.

Run `npm audit` periodically on the development dependencies.
