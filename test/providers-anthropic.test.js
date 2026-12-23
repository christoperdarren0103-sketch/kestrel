import test from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicProvider, toAnthropicMessages } from '../src/providers/anthropic.js';
import { ProviderError, isAbortError } from '../src/providers/http.js';
import { createProvider } from '../src/providers/index.js';
import { normalizeConfig, resolveSettings, MissingKeyError } from '../src/config.js';
import { KestrelError } from '../src/paths.js';
import {
  startServer,
  sseHead,
  writeAnthropicChunks,
  anthropicTextEvents,
  anthropicToolEvents,
  sleep,
} from '../scripts/test-helpers.js';

function anthropicSettings(overrides = {}, env = {}) {
  return resolveSettings(
    normalizeConfig({ provider: 'anthropic', apiKey: 'ant-key', checkpoints: false, ...overrides }),
    { env },
  );
}

function serverSettings(server, extra = {}) {
  return anthropicSettings({ baseUrl: `${server.url}/v1`, model: 'claude-test-model', ...extra });
}

test('toAnthropicMessages maps block types and merges consecutive same-role messages', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: 'again' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'thinking' }, { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.txt' } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'grep' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file text' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: { ok: true, lines: [1, 2] }, is_error: true }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu3', content: '' }] },
    { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }, { type: 'text', text: 'look' }] },
    { role: 'assistant', content: [{ type: 'unknown_block', foo: 1 }] },
    { role: 'assistant', content: [] },
    { role: 'assistant' },
  ];
  const out = toAnthropicMessages(messages);
  assert.equal(out.length, 3);
  assert.equal(out[0].role, 'user');
  assert.deepEqual(out[0].content, [
    { type: 'text', text: 'hello' },
    { type: 'text', text: 'again' },
  ]);
  assert.equal(out[1].role, 'assistant');
  assert.deepEqual(out[1].content, [
    { type: 'text', text: 'thinking' },
    { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.txt' } },
    { type: 'tool_use', id: 'tu2', name: 'grep', input: {} },
  ]);
  assert.equal(out[2].role, 'user');
  assert.deepEqual(out[2].content, [
    { type: 'tool_result', tool_use_id: 'tu1', content: 'file text' },
    { type: 'tool_result', tool_use_id: 'tu2', content: '{"ok":true,"lines":[1,2]}', is_error: true },
    { type: 'tool_result', tool_use_id: 'tu3', content: '(no output)' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: 'look' },
  ]);
  assert.deepEqual(toAnthropicMessages([]), []);
  assert.deepEqual(toAnthropicMessages(null), []);
  // Messages that become empty are skipped rather than breaking alternation.
  assert.deepEqual(toAnthropicMessages([{ role: 'user', content: [{ type: 'text', text: '' }] }]), []);
});

test('AnthropicProvider validates key and base URL in the constructor', () => {
  const noKey = resolveSettings(normalizeConfig({ provider: 'anthropic' }), { env: {} });
  assert.throws(() => new AnthropicProvider(noKey), (err) => err instanceof MissingKeyError && err.code === 'NO_API_KEY');
  const noBase = { ...anthropicSettings(), baseUrl: '' };
  assert.throws(
    () => new AnthropicProvider(noBase),
    (err) => err instanceof KestrelError && err.code === 'BAD_CONFIG' && /baseUrl/.test(err.hint),
  );
  // Valid settings do not throw.
  assert.ok(new AnthropicProvider(anthropicSettings()) instanceof AnthropicProvider);
});

test('AnthropicProvider streams SSE text and sends a properly shaped request', async () => {
  const server = await startServer(async (entry, res) => {
    writeAnthropicChunks(res, anthropicTextEvents('Hello from Claude', { inputTokens: 20, outputTokens: 8 }));
  });
  try {
    const settings = serverSettings(server, { maxTokens: 512, temperature: 0.4 });
    const provider = new AnthropicProvider(settings);
    const deltas = [];
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'abc' }] },
    ];
    const tools = [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ];
    const result = await provider.stream({
      system: 'You are helpful.',
      messages,
      tools,
      onTextDelta: (d) => deltas.push(d),
    });

    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/messages');
    assert.equal(req.headers['x-api-key'], 'ant-key');
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    assert.match(req.headers['content-type'], /application\/json/);
    assert.equal(req.body.model, 'claude-test-model');
    assert.equal(req.body.max_tokens, 512);
    assert.equal(req.body.stream, true);
    assert.equal(req.body.system, 'You are helpful.');
    assert.equal(req.body.temperature, 0.4);
    assert.deepEqual(req.body.messages, [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'abc' }] },
    ]);
    assert.deepEqual(req.body.tools, [
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ]);

    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'Hello from Claude' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 8 },
    });
    assert.equal(deltas.length, 2);
    assert.equal(deltas.join(''), 'Hello from Claude');
  } finally {
    await server.close();
  }
});

test('AnthropicProvider omits optional fields when unset and handles custom max tokens fallback', async () => {
  const server = await startServer(async (entry, res) => {
    writeAnthropicChunks(res, anthropicTextEvents('ok', { inputTokens: 1, outputTokens: 1 }));
  });
  try {
    const settings = serverSettings(server, { maxTokens: 0, temperature: null });
    // normalizeConfig clamps maxTokens to at least 8192 when given 0, so force the fallback directly.
    settings.maxTokens = 0;
    const provider = new AnthropicProvider(settings);
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] });
    const body = server.requests[0].body;
    assert.equal(body.max_tokens, 8192);
    assert.equal('system' in body, false);
    assert.equal('tools' in body, false);
    assert.equal('temperature' in body, false);
    assert.equal(result.content[0].text, 'ok');
  } finally {
    await server.close();
  }
});

test('AnthropicProvider parses interleaved blocks, partial tool JSON, initial inputs, and cache tokens', async () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test-model',
        content: [],
        usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'edit_file', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt",' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"old":"x","new":"y"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Look' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ing' } },
    { type: 'content_block_start', index: 2 + 1, content_block: { type: 'tool_use', id: 'tu_2', name: 'grep', input: { pattern: 'foo' } } },
    { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'tu_3', name: 'bad_args', input: {} } },
    { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '[1,2,3]' } },
    { type: 'content_block_start', index: 5, content_block: { type: 'tool_use', id: 'tu_4', name: 'broken', input: {} } },
    { type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ];
  const server = await startServer(async (entry, res) => writeAnthropicChunks(res, events));
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    const deltas = [];
    const result = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['Look', 'ing']);
    assert.equal(result.stopReason, 'tool_use');
    assert.deepEqual(result.usage, { inputTokens: 17, outputTokens: 20 });
    assert.equal(result.content.length, 5);
    assert.deepEqual(result.content[0], { type: 'text', text: 'Looking' });
    assert.deepEqual(result.content[1], {
      type: 'tool_use',
      id: 'tu_1',
      name: 'edit_file',
      input: { path: 'a.txt', old: 'x', new: 'y' },
    });
    // A block with no argument deltas keeps the input from its start block.
    assert.deepEqual(result.content[2], { type: 'tool_use', id: 'tu_2', name: 'grep', input: { pattern: 'foo' } });
    assert.equal(result.content[3].name, 'bad_args');
    assert.deepEqual(result.content[3].input, {});
    assert.match(result.content[3]._parse_error, /must be a JSON object/);
    assert.equal(result.content[4].name, 'broken');
    assert.deepEqual(result.content[4].input, {});
    assert.match(result.content[4]._parse_error, /Invalid JSON in tool arguments/);
  } finally {
    await server.close();
  }
});

test('AnthropicProvider tool event helper produces expected tool_use blocks', async () => {
  const calls = [
    { id: 'toolu_a', name: 'read_file', args: { path: 'a.txt' } },
    { id: 'toolu_b', name: 'grep', args: '{"pattern":"needle","literal":true}' },
  ];
  const server = await startServer(async (entry, res) => writeAnthropicChunks(res, anthropicToolEvents(calls)));
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    assert.equal(result.stopReason, 'tool_use');
    assert.deepEqual(result.content, [
      { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'toolu_b', name: 'grep', input: { pattern: 'needle', literal: true } },
    ]);
    assert.deepEqual(result.usage, { inputTokens: 25, outputTokens: 12 });
  } finally {
    await server.close();
  }
});

test('AnthropicProvider surfaces stream error events with retryable flags', async () => {
  let mode = 'overloaded';
  const server = await startServer(async (entry, res) => {
    const errorType = mode === 'overloaded' ? 'overloaded_error' : mode === 'api' ? 'api_error' : 'invalid_request_error';
    writeAnthropicChunks(res, [
      { type: 'message_start', message: { id: 'm', usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'error', error: { type: errorType, message: `${mode} failure` } },
    ]);
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.code, 'STREAM_ERROR');
        assert.equal(err.type, 'overloaded_error');
        assert.equal(err.retryable, true);
        assert.match(err.message, /Anthropic stream error: overloaded failure/);
        assert.match(err.hint, /temporary problem/);
        return true;
      },
    );
    mode = 'invalid_request_error';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err instanceof ProviderError && err.code === 'STREAM_ERROR' && err.retryable === false && err.hint === '',
    );
    // api_error is treated as retryable too.
    mode = 'api';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err instanceof ProviderError && err.code === 'STREAM_ERROR' && err.type === 'api_error' && err.retryable === true,
    );
  } finally {
    await server.close();
  }
});

test('AnthropicProvider rejects empty streams and garbage data with EMPTY_STREAM', async () => {
  let kind = 'comment';
  const server = await startServer(async (entry, res) => {
    sseHead(res);
    if (kind === 'comment') res.write(': keepalive\n\n');
    else res.write('data: this is not json\n\nevent: ping\n\n');
    res.end();
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    for (const k of ['comment', 'garbage']) {
      kind = k;
      await assert.rejects(
        () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
        (err) => err instanceof ProviderError && err.code === 'EMPTY_STREAM' && err.retryable === true && /closed the stream without sending data/.test(err.message),
      );
    }
  } finally {
    await server.close();
  }
});

test('AnthropicProvider decodes non-streaming JSON responses and errors', async () => {
  let reply = 'full';
  const server = await startServer(async (entry, res) => {
    if (reply === 'full') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_full',
          type: 'message',
          role: 'assistant',
          model: 'claude-test-model',
          content: [
            { type: 'text', text: 'Full answer' },
            { type: 'tool_use', id: 'tu_full', name: 'read_file', input: { path: 'x.txt' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 11, output_tokens: 7 },
        }),
      );
    } else if (reply === 'type-error') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy now' } }));
    } else if (reply === 'error-only') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request' } }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not actually json');
    }
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    let deltas = [];
    const full = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(full, {
      content: [
        { type: 'text', text: 'Full answer' },
        { type: 'tool_use', id: 'tu_full', name: 'read_file', input: { path: 'x.txt' } },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 11, outputTokens: 7 },
    });
    assert.deepEqual(deltas, ['Full answer']);

    reply = 'type-error';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err.code === 'STREAM_ERROR' && err.retryable === true && /busy now/.test(err.message),
    );

    reply = 'error-only';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err.code === 'STREAM_ERROR' && err.retryable === false && /bad request/.test(err.message),
    );

    reply = 'html';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err instanceof ProviderError && err.code === 'BAD_RESPONSE' && /non-JSON response/.test(err.message) && /\/v1/.test(err.hint),
    );
  } finally {
    await server.close();
  }
});

test('AnthropicProvider reports HTTP 401 without retrying and passes the API key env hint', async () => {
  const server = await startServer(async (entry, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        assert.equal(err.message, 'Authentication failed (401): invalid x-api-key');
        assert.match(err.hint, /ANTHROPIC_API_KEY/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('AnthropicProvider retries a 529 overload response and notifies onRetry', async () => {
  let calls = 0;
  const server = await startServer(async (entry, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(529, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      return;
    }
    writeAnthropicChunks(res, anthropicTextEvents('recovered', { inputTokens: 3, outputTokens: 2 }));
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    const retries = [];
    const result = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      onRetry: (info) => retries.push(info),
    });
    assert.equal(result.content[0].text, 'recovered');
    assert.equal(server.requests.length, 2);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].attempt, 1);
    assert.equal(retries[0].error.status, 529);
    assert.equal(retries[0].delayMs, 0);
  } finally {
    await server.close();
  }
});

test('AnthropicProvider honors a pre-aborted signal without making a request', async () => {
  const server = await startServer(async (entry, res) => {
    writeAnthropicChunks(res, anthropicTextEvents('never'));
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [], signal: AbortSignal.abort() }),
      (err) => isAbortError(err),
    );
    await sleep(10);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test('AnthropicProvider aborts an in-flight stream when the signal fires', async () => {
  const server = await startServer(async (entry, res) => {
    sseHead(res);
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}\n\n`);
    await new Promise((resolve) => res.on('close', resolve));
  });
  try {
    const provider = new AnthropicProvider(serverSettings(server));
    const controller = new AbortController();
    const seen = [];
    await assert.rejects(
      () =>
        provider.stream({
          messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
          signal: controller.signal,
          onTextDelta: (d) => {
            seen.push(d);
            controller.abort();
          },
        }),
      (err) => isAbortError(err),
    );
    assert.deepEqual(seen, ['partial']);
  } finally {
    await server.close();
  }
});

test('createProvider dispatches by protocol and rejects unknown protocols', () => {
  const anthropic = createProvider(anthropicSettings());
  assert.ok(anthropic instanceof AnthropicProvider);
  const openaiSettings = resolveSettings(normalizeConfig({ provider: 'openai', apiKey: 'sk-test' }), { env: {} });
  const openai = createProvider(openaiSettings);
  assert.equal(openai.constructor.name, 'OpenAIProvider');
  assert.equal(openai.label, 'OpenAI');
  assert.throws(() => createProvider({ ...openaiSettings, protocol: 'mystery' }), /Unsupported provider protocol: mystery/);
});
