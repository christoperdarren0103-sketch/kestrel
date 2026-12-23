// Shared helpers for Kestrel's test suite. Lives outside test/ so Node's
// default test discovery does not run it as a test file.
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable, PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, resolveSettings } from '../src/config.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KESTREL_BIN = path.join(REPO_ROOT, 'bin', 'kestrel.js');

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function makeTempDir(prefix = 'kestrel-test-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir) {
  if (!dir) return;
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

// Create a temp workspace + home, run fn, and always clean both up.
export async function withWorkspace(fn, { prefix = 'kestrel-test-' } = {}) {
  const root = await makeTempDir(prefix);
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(work, { recursive: true });
  try {
    return await fn({ root, home, work });
  } finally {
    await removeDir(root);
  }
}

// A Writable that records everything written to it. `.text` is a live getter.
export function captureStream({ columns = 100, rows = 30, isTTY = false } = {}) {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString();
      cb();
    },
  });
  stream.columns = columns;
  stream.rows = rows;
  stream.isTTY = isTTY;
  Object.defineProperty(stream, 'text', { get: () => text, enumerable: true });
  stream.reset = () => {
    text = '';
  };
  return stream;
}

export function emptyPassThrough() {
  return new PassThrough();
}

// Poll a predicate until it returns truthy or the timeout expires.
export async function waitFor(predicate, { timeout = 6000, interval = 15, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await predicate();
    if (value) return value;
    await sleep(interval);
  }
  const err = new Error(`Timed out waiting for ${label}`);
  err.code = 'WAIT_TIMEOUT';
  throw err;
}

// Build a valid resolved settings object for unit tests. No real keys or network.
export function makeSettings(overrides = {}, env = {}) {
  const config = normalizeConfig({
    provider: 'custom',
    model: 'mock-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'test-key',
    checkpoints: false,
    ...overrides,
  });
  return resolveSettings(config, { env });
}

export function makeConfig(overrides = {}) {
  return normalizeConfig({
    provider: 'custom',
    model: 'mock-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'test-key',
    checkpoints: true,
    ...overrides,
  });
}

// A tiny controllable chat model for Agent tests. Each script item is either a
// result object or a function (request) => result | Promise<result>. A script
// item may also carry `{ emitDeltas: [...], error }`.
export function scriptedProvider(scripts) {
  let index = 0;
  const calls = [];
  return {
    calls,
    get remaining() {
      return Math.max(0, scripts.length - index);
    },
    async stream(request) {
      calls.push(request);
      if (index >= scripts.length) {
        throw new Error(`scriptedProvider: no script for request ${index + 1}`);
      }
      const item = scripts[index++];
      const resolved = typeof item === 'function' ? await item(request) : item;
      if (resolved && resolved.error) throw resolved.error;
      if (resolved && Array.isArray(resolved.emitDeltas)) {
        for (const delta of resolved.emitDeltas) {
          if (typeof request.onTextDelta === 'function') request.onTextDelta(delta);
        }
      }
      if (resolved && resolved.result) return resolved.result;
      return resolved;
    },
  };
}

export function textResult(text, { usage = { inputTokens: 10, outputTokens: 5 }, stopReason = 'end_turn' } = {}) {
  return { content: text ? [{ type: 'text', text }] : [], stopReason, usage };
}

export function toolResult(calls, { usage = { inputTokens: 12, outputTokens: 6 }, stopReason = 'tool_use', text = '' } = {}) {
  const content = [];
  if (text) content.push({ type: 'text', text });
  for (const call of calls) {
    content.push({
      type: 'tool_use',
      id: call.id || `call_${content.length + 1}`,
      name: call.name,
      input: call.input || {},
      ...(call._parse_error ? { _parse_error: call._parse_error } : {}),
    });
  }
  return { content, stopReason, usage };
}

// ---------------------------------------------------------------------------
// Local mock model servers
// ---------------------------------------------------------------------------

export async function startServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const entry = { method: req.method, url: req.url, headers: req.headers, body, raw };
    requests.push(entry);
    try {
      await handler(entry, res, req);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err && err.message ? err.message : String(err) } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sseHead(res, { status = 200, headers = {} } = {}) {
  res.writeHead(status, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...headers,
  });
}

export function writeOpenAIChunks(res, chunks, { done = true } = {}) {
  sseHead(res);
  for (const chunk of chunks) {
    res.write(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`);
  }
  if (done) res.write('data: [DONE]\n\n');
  res.end();
}

export function openaiTextChunks(text, { usage = { prompt_tokens: 100, completion_tokens: 20 }, finishReason = 'stop', split = 2 } = {}) {
  const chunks = [];
  const size = Math.max(1, Math.ceil(text.length / Math.max(1, split)));
  for (let i = 0; i < text.length; i += size) {
    chunks.push({ choices: [{ index: 0, delta: { content: text.slice(i, i + size) } }] });
  }
  if (text.length === 0) chunks.push({ choices: [{ index: 0, delta: { content: '' } }] });
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
  if (usage) chunks.push({ choices: [], usage });
  return chunks;
}

export function openaiToolChunks(calls, { usage = { prompt_tokens: 120, completion_tokens: 30 } } = {}) {
  const chunks = [];
  calls.forEach((call, index) => {
    const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args || {});
    chunks.push({
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index,
                id: call.id || `call_${index + 1}`,
                type: 'function',
                function: { name: call.name, arguments: args },
              },
            ],
          },
        },
      ],
    });
  });
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  if (usage) chunks.push({ choices: [], usage });
  return chunks;
}

export function writeAnthropicChunks(res, events) {
  sseHead(res);
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

export function anthropicTextEvents(text, { model = 'claude-test', inputTokens = 20, outputTokens = 8, stopReason = 'end_turn', split = 2 } = {}) {
  const events = [
    {
      type: 'message_start',
      message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: inputTokens, output_tokens: 0 } },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ];
  const size = Math.max(1, Math.ceil(text.length / Math.max(1, split)));
  for (let i = 0; i < text.length; i += size) {
    events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(i, i + size) } });
  }
  events.push(
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } },
    { type: 'message_stop' },
  );
  return events;
}

export function anthropicToolEvents(calls, { model = 'claude-test', inputTokens = 25, outputTokens = 12 } = {}) {
  const events = [
    {
      type: 'message_start',
      message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: inputTokens, output_tokens: 0 } },
    },
  ];
  calls.forEach((call, index) => {
    const json = typeof call.args === 'string' ? call.args : JSON.stringify(call.args || {});
    events.push({
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: call.id || `toolu_${index + 1}`, name: call.name, input: {} },
    });
    const mid = Math.max(1, Math.ceil(json.length / 2));
    events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, mid) } });
    if (mid < json.length) {
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(mid) } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push(
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  );
  return events;
}

// ---------------------------------------------------------------------------
// CLI subprocess helpers
// ---------------------------------------------------------------------------

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'DEEPSEEK_API_KEY',
    'GROQ_API_KEY',
    'OLLAMA_API_KEY',
    'KESTREL_API_KEY',
    'KESTREL_PROVIDER',
    'KESTREL_MODEL',
    'KESTREL_BASE_URL',
    'KESTREL_MAX_TOKENS',
    'KESTREL_EDITOR',
    'VISUAL',
    'EDITOR',
    'NO_COLOR',
    'FORCE_COLOR',
    'KESTREL_HOME',
  ]) {
    delete env[key];
  }
  return { ...env, NO_COLOR: '1', ...extra };
}

export function runCli(args, { cwd, env = {}, input = '', timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [KESTREL_BIN, ...args], {
      cwd,
      env: cleanEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out after ${timeout}ms: kestrel ${args.join(' ')}`));
    }, timeout);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}
