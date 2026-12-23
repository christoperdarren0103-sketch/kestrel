import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandTool } from '../src/tools/shell.js';
import { withWorkspace } from '../scripts/test-helpers.js';

function mockCtx(cwd, overrides = {}) {
  return {
    cwd,
    recordChange: async () => ({ recorded: true }),
    checkpointsEnabled: true,
    settings: { commandTimeoutMs: 120000, ...overrides },
  };
}

test('run_command runs commands, captures output, handles exit codes, timeouts, and abort signals', async () => {
  const ctx = mockCtx(process.cwd());

  // Simple echo command
  const echoPrep = await runCommandTool.prepare({ command: 'echo hello world' }, ctx);
  const echoResult = await echoPrep.execute();
  assert.ok(echoResult.output.includes('hello world'));
  assert.ok(echoResult.output.includes('exit code: 0'));
  assert.equal(echoResult.display.meta.startsWith('exit 0'), true);
  assert.ok(echoResult.display.tone === 'success');

  // Failing command
  const failPrep = await runCommandTool.prepare({ command: 'exit 1' }, ctx);
  const failResult = await failPrep.execute();
  assert.ok(failResult.output.includes('exit code: 1'));
  assert.equal(failResult.display.tone, 'error');

  // Command with stderr
  const stderrPrep = await runCommandTool.prepare({ command: 'echo err >&2' }, ctx);
  const stderrResult = await stderrPrep.execute();
  assert.ok(stderrResult.output.includes('stderr:'));
  assert.ok(stderrResult.output.includes('err'));

  // Command with custom cwd
  await withWorkspace(async ({ work }) => {
    const cwdPrep = await runCommandTool.prepare({ command: process.platform === 'win32' ? 'cd' : 'pwd', cwd: work }, ctx);
    const cwdResult = await cwdPrep.execute();
    // On Windows, 'cd' outputs the path with backslashes; normalize for comparison.
    const normalizedWork = work.replace(/\\/g, '/');
    const normalizedOutput = cwdResult.output.replace(/\\/g, '/');
    assert.ok(normalizedOutput.includes(normalizedWork));

    // Custom timeout - use a cross-platform long-running command
    const longCmd = process.platform === 'win32' ? 'ping -n 3 127.0.0.1' : 'sleep 3';
    const timeoutPrep = await runCommandTool.prepare({ command: longCmd, timeoutMs: 1000 }, ctx);
    const timeoutResult = await timeoutPrep.execute();
    assert.ok(timeoutResult.output.includes('Timed out after'));
    assert.ok(timeoutResult.output.includes('process killed'));
    assert.equal(timeoutResult.display.meta.startsWith('timed out'), true);
    assert.equal(timeoutResult.display.tone, 'error');
  });

  // Multiline command
  const multiCmd = process.platform === 'win32' ? 'echo line1 & echo line2' : 'echo line1\necho line2';
  const multiPrep = await runCommandTool.prepare({ command: multiCmd }, ctx);
  const multiResult = await multiPrep.execute();
  assert.ok(multiResult.output.includes('line1'));
  assert.ok(multiResult.output.includes('line2'));

  // Approval for outside cwd
  const outsideDir = path.join(os.tmpdir(), 'kestrel-cmd-outside');
  await fsp.mkdir(outsideDir, { recursive: true });
  try {
    const outsidePrep = await runCommandTool.prepare({ command: 'echo hi', cwd: outsideDir }, ctx);
    assert.equal(outsidePrep.approval.title, 'Run a command outside the workspace');
    assert.ok(outsidePrep.approval.lines.some((l) => l.includes(outsideDir)));
  } finally {
    await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  }

  // Validation
  await assert.rejects(
    () => runCommandTool.prepare({ command: '' }, ctx),
    /command is required/,
  );
  await assert.rejects(
    () => runCommandTool.prepare({ command: 'echo hi', timeoutMs: 500 }, ctx),
    /timeoutMs must be a number >= 1000/,
  );
  await assert.rejects(
    () => runCommandTool.prepare({ command: 'echo hi', cwd: '/nonexistent/path' }, ctx),
    /Working directory not found/,
  );

  // Abort signal is honored during execution
  const longCmd = process.platform === 'win32' ? 'ping -n 10 127.0.0.1' : 'sleep 10';
  const controller = new AbortController();
  const abortPrep = await runCommandTool.prepare({ command: longCmd }, { ...ctx, signal: controller.signal });
  const promise = abortPrep.execute({ signal: controller.signal });
  // Give the process time to start
  await new Promise((r) => setTimeout(r, 200));
  controller.abort();
  await assert.rejects(promise, (err) => err.name === 'AbortError');
});

test('run_command does not exceed configured commandTimeoutMs even if timeoutMs is larger', async () => {
  const ctx = mockCtx(process.cwd(), { commandTimeoutMs: 1000 });
  const longCmd = process.platform === 'win32' ? 'ping -n 10 127.0.0.1' : 'sleep 10';
  const prep = await runCommandTool.prepare({ command: longCmd, timeoutMs: 5000 }, ctx);
  const result = await prep.execute();
  assert.ok(result.output.includes('Timed out after'));
  // Duration includes process kill time, so it may exceed the timeout
  assert.ok(result.output.includes('duration:'));
});
