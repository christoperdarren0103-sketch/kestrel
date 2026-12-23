# Contributing to Kestrel

Thank you for your interest in contributing! Kestrel is a community project and we welcome contributions of all kinds.

## Ways to contribute

- **Bug reports** — File an issue with a clear reproduction case.
- **Feature requests** — Open an issue describing the use case.
- **Code changes** — Submit a pull request.
- **Documentation** — Fix typos, add examples, improve clarity.
- **Testing** — Add test cases, run the suite on different platforms.

## Development setup

```bash
git clone https://github.com/yourname/kestrel
cd kestrel
npm install
npm test        # runs the test suite
npm run check   # syntax + metadata validation
```

## Code style

- Pure Node.js ESM — no bundlers, no transpilers.
- Target Node ≥ 20. Use modern syntax (top-level await, `import`/`export`, `node:test`).
- Zero runtime dependencies. Prefer built-in modules (`node:fs/promises`, `node:crypto`, etc.).
- Run `npm test` and `npm run check` before committing.
- Keep functions small and focused. Export pure functions where possible.
- Use `KestrelError` with `code` and `hint` for user-facing errors.

## Testing

- Tests live in `test/*.test.js` and use `node:test`.
- Shared test helpers are in `scripts/test-helpers.js` (not in `test/` to avoid discovery).
- Run `node --test test/*.test.js` or `npm test`.
- Tests must be deterministic and fast. Use ephemeral ports and temp directories.
- Mock providers with local HTTP servers (see `scripts/test-helpers.js`).

## Pull request process

1. Fork the repo and create a feature branch.
2. Make your changes with clear, atomic commits.
3. Run `npm test && npm run check`.
4. Open a PR against `main` with a clear description.
5. Address review feedback.
6. Squash and merge when approved.

## Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add /grep command
fix: handle CRLF in edit_file
docs: update README for Termux
test: add walkFiles maxFiles test
chore: update check.js for new files
```

## Reporting security issues

See [SECURITY.md](SECURITY.md) for responsible disclosure.

## Code of conduct

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
