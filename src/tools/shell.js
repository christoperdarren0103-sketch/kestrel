import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import { resolveUserPath, displayPath, isInsideReal } from '../paths.js';
import { createAbortError, throwIfAborted } from '../providers/http.js';

class Capture {
  constructor(headLimit = 6000, tailLimit = 8000) {
    this.headLimit = headLimit;
    this.tailLimit = tailLimit;
    this.head = '';
    this.tail = '';
    this.dropped = 0;
  }

  push(chunk) {
    if (!chunk) return;
    let text = String(chunk);
    if (this.head.length < this.headLimit) {
      const need = this.headLimit - this.head.length;
      this.head += text.slice(0, need);
      text = text.slice(need);
    }
    if (text) {
      this.tail += text;
      if (this.tail.length > this.tailLimit) {
        const overflow = this.tail.length - this.tailLimit;
        this.dropped += overflow;
        this.tail = this.tail.slice(-this.tailLimit);
      }
    }
  }

  text() {
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n… [${this.dropped} characters omitted] …\n${this.tail}`;
  }
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
      try {
        child.kill();
      } catch {
        // ignore
      }
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

function displayOutputLines(stdout, stderr, failed, timedOut) {
  let combined = '';
  if (stdout) combined += stdout;
  if (stderr) {
    if (combined && !combined.endsWith('\n')) combined += '\n';
    combined += stderr;
  }
  if (!combined.trim()) return [];
  let lines = combined.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length > 80) {
    // Avoid huge intermediate arrays for noisy commands.
    lines = failed || timedOut ? lines.slice(-80) : lines.slice(0, 80);
  }
  if (failed || timedOut) {
    lines = lines.slice(-10);
  } else {
    lines = lines.slice(0, 6);
  }
  return lines.map((line) => ({ text: line, tone: failed || timedOut ? 'error' : 'dim' }));
}

function formatOutput({ stdout, stderr, exitCode, signal, timedOut, durationMs, timeoutMs }) {
  const parts = [];
  if (timedOut) parts.push(`Timed out after ${(timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1)}s; process killed.`);
  parts.push(`exit code: ${exitCode === null || exitCode === undefined ? `none${signal ? ` (killed by ${signal})` : ''}` : exitCode}`);
  parts.push(`duration: ${(durationMs / 1000).toFixed(2)}s`);
  if (stdout) parts.push(`stdout:\n${stdout}`);
  if (stderr) parts.push(`stderr:\n${stderr}`);
  if (!stdout && !stderr) parts.push('(no output)');
  return parts.join('\n');
}

export const runCommandTool = {
  name: 'run_command',
  mutating: true,
  description:
    'Run a shell command in the workspace (or another cwd) and return stdout, stderr, exit code, and duration. You have full filesystem access once the user approves. Always requires user approval unless run_command is pre-approved. Commands are non-interactive (stdin is closed) and are killed after the timeout. Use for tests, builds, git, package managers, and scripts. Do not use for reading files when read_file works; prefer grep/list_files for searching.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to run.' },
      cwd: { type: 'string', description: 'Optional working directory (defaults to workspace root).' },
      timeoutMs: { type: 'integer', minimum: 1000, description: 'Optional timeout in milliseconds (bounded by the configured commandTimeoutMs).' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  target(input) {
    return String((input && input.command) || '').replace(/\s+/g, ' ').trim();
  },
  async prepare(input, ctx) {
    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim()) throw new Error('command is required.');
    const rawCwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : '';
    const cwdAbs = rawCwd ? resolveUserPath(rawCwd, ctx.cwd) : ctx.cwd;
    let st;
    try {
      st = await fsp.stat(cwdAbs);
    } catch {
      throw new Error(`Working directory not found: ${cwdAbs}`);
    }
    if (!st.isDirectory()) throw new Error(`Working directory is not a directory: ${cwdAbs}`);
    const maxTimeout = ctx.settings?.commandTimeoutMs || 120000;
    let timeoutMs = maxTimeout;
    if (input.timeoutMs !== undefined) {
      const t = Number(input.timeoutMs);
      if (!Number.isFinite(t) || t < 1000) throw new Error('timeoutMs must be a number >= 1000.');
      timeoutMs = Math.min(Math.trunc(t), maxTimeout);
    }
    const target = command.replace(/\s+/g, ' ').trim();
    const outside = !isInsideReal(cwdAbs, ctx.cwd);
    const commandLines = command.split(/\r?\n/);
    const shownCommand = commandLines.length > 1 ? ['$ ' + commandLines[0], ...commandLines.slice(1).map((l) => '  ' + l)] : [`$ ${command}`];
    return {
      policy: 'mutate',
      mutating: true,
      display: { target },
      approval: {
        kind: 'mutate',
        title: outside ? 'Run a command outside the workspace' : 'Run a shell command',
        lines: [...shownCommand, `in ${cwdAbs}`],
      },
      async execute({ signal } = {}) {
        throwIfAborted(signal);
        const started = Date.now();
        const stdout = new Capture();
        const stderr = new Capture();
        const isWin = process.platform === 'win32';
        const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
        const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
        const env = {
          ...process.env,
          KESTREL: '1',
          KESTREL_AGENT: '1',
          PAGER: 'cat',
          GIT_PAGER: 'cat',
          GIT_TERMINAL_PROMPT: '0',
        };
        const result = await new Promise((resolve, reject) => {
          let settled = false;
          let timedOut = false;
          let aborted = false;
          let child;
          let timer = null;
          let forceTimer = null;
          const finish = (value, err) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (forceTimer) clearTimeout(forceTimer);
            if (signal) signal.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve(value);
          };
          const killIfStuck = () => {
            forceTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
              if (aborted) finish(null, createAbortError());
              else {
                finish(
                  {
                    exitCode: null,
                    signal: 'SIGKILL',
                    timedOut: true,
                    durationMs: Date.now() - started,
                    stdout: stdout.text(),
                    stderr: stderr.text(),
                  },
                  null,
                );
              }
            }, 1500);
            if (forceTimer.unref) forceTimer.unref();
          };
          const onAbort = () => {
            if (settled || aborted) return;
            aborted = true;
            killTree(child);
            // Never let a process that ignores termination hang the agent.
            killIfStuck();
          };
          try {
            child = spawn(shell, args, {
              cwd: cwdAbs,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: !isWin,
              windowsHide: true,
            });
          } catch (err) {
            finish(null, new Error(`Failed to start shell: ${err.message}`));
            return;
          }
          child.stdout.on('data', (chunk) => stdout.push(chunk.toString('utf8')));
          child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')));
          child.stdout.on('error', () => {});
          child.stderr.on('error', () => {});
          child.on('error', (err) => {
            finish(null, new Error(`Failed to start shell: ${err.message}`));
          });
          timer = setTimeout(() => {
            timedOut = true;
            if (signal) signal.removeEventListener('abort', onAbort);
            killTree(child);
            // If the process tree refuses to die, do not hang the agent.
            killIfStuck();
          }, timeoutMs);
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
          child.on('close', (code, sig) => {
            if (aborted) {
              finish(null, createAbortError());
              return;
            }
            finish(
              {
                exitCode: code,
                signal: sig || null,
                timedOut,
                durationMs: Date.now() - started,
                stdout: stdout.text(),
                stderr: stderr.text(),
              },
              null,
            );
          });
        });

        const failed = result.timedOut || result.exitCode !== 0;
        const seconds = (result.durationMs / 1000).toFixed(1);
        let meta;
        if (result.timedOut) meta = `timed out after ${(timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1)}s`;
        else if (result.exitCode === 0) meta = `exit 0 · ${seconds}s`;
        else if (result.exitCode !== null) meta = `exit ${result.exitCode} · ${seconds}s`;
        else meta = `signal ${result.signal || '?'} · ${seconds}s`;
        return {
          output: formatOutput({ ...result, timeoutMs }),
          display: {
            meta,
            tone: failed ? 'error' : 'success',
            lines: displayOutputLines(result.stdout, result.stderr, failed, result.timedOut),
          },
        };
      },
    };
  },
};
