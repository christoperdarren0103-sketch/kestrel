import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIProvider, toOpenAIMessages } from '../src/providers/openai.js';
import { ProviderError, isAbortError } from '../src/providers/http.js';
import { normalizeConfig, resolveSettings, MissingKeyError } from '../src/config.js';
import { KestrelError } from '../src/paths.js';
import {
  startServer,
  sseHead,
  writeOpenAIChunks,
  openaiTextChunks,
  openaiToolChunks,
  sleep,
} from '../scripts/test-helpers.js';

function openaiSettings(overrides = {}, env = {}) {
  return resolveSettings(
    normalizeConfig({ provider: 'openai', apiKey: 'sk-test', checkpoints: false, ...overrides }),
    { env },
  );
}

function serverSettings(server, extra = {}) {
  return openaiSettings({ baseUrl: `${server.url}/v1`, model: 'gpt-test', ...extra });
}

function customSettings(server, extra = {}) {
  return resolveSettings(
    normalizeConfig({
      provider: 'custom',
      model: 'local-test',
      baseUrl: `${server.url}/v1`,
      apiKey: 'local-key',
      checkpoints: false,
      ...extra,
    }),
    { env: {} },
  );
}

test('toOpenAIMessages translates system, user, assistant, tool, and image content', () => {
  assert.deepEqual(toOpenAIMessages([], ''), []);
  assert.deepEqual(toOpenAIMessages(null, ''), []);
  assert.deepEqual(toOpenAIMessages([{ role: 'user', content: [{ type: 'text', text: '' }] }], ''), []);

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'First line' }, { type: 'text', text: 'Second line' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Part one' }, { type: 'text', text: 'Part two' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking now' }, { type: 'tool_use', id: 'call_2', name: 'grep', input: { pattern: 'x' } }] },
    { role: 'assistant', content: [{ type: 'text', text: '' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Before' },
        { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
        { type: 'tool_result', tool_use_id: 'call_2', content: { ok: true } },
        { type: 'tool_result', tool_use_id: 'call_3', content: '' },
        { type: 'text', text: 'After' },
        { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' },
      ],
    },
    { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'REVG' }, { type: 'text', text: 'What is this?' }] },
  ];
  const out = toOpenAIMessages(messages, 'System rules');
  assert.deepEqual(out, [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'First line\n\nSecond line' },
    { role: 'assistant', content: 'Part one\n\nPart two' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
    },
    {
      role: 'assistant',
      content: 'Checking now',
      tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } }],
    },
    { role: 'user', content: 'Before' },
    { role: 'tool', tool_call_id: 'call_1', content: 'file body' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"ok":true}' },
    { role: 'tool', tool_call_id: 'call_3', content: '(no output)' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'After' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,REVG' } },
        { type: 'text', text: 'What is this?' },
      ],
    },
  ]);
});

test('OpenAIProvider validates key and base URL in the constructor', () => {
  const noKey = resolveSettings(normalizeConfig({ provider: 'openai' }), { env: {} });
  assert.throws(() => new OpenAIProvider(noKey), (err) => err instanceof MissingKeyError && err.code === 'NO_API_KEY');
  const noBase = { ...openaiSettings(), baseUrl: '' };
  assert.throws(
    () => new OpenAIProvider(noBase),
    (err) => err instanceof KestrelError && err.code === 'BAD_CONFIG' && /baseUrl/.test(err.hint),
  );
  assert.ok(new OpenAIProvider(openaiSettings()) instanceof OpenAIProvider);
});

test('OpenAIProvider streams SSE text and sends a properly shaped request', async () => {
  const server = await startServer(async (entry, res) => {
    writeOpenAIChunks(res, openaiTextChunks('Hello from GPT', { usage: { prompt_tokens: 100, completion_tokens: 20 } }));
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server, { maxTokens: 300, temperature: 0.2 }));
    const deltas = [];
    const result = await provider.stream({
      system: 'You are terse.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Read a.txt' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Sure.' },
            { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'hello' },
            { type: 'text', text: 'Now summarize.' },
          ],
        },
      ],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
        { name: 'list_files', description: 'List files' },
      ],
      onTextDelta: (d) => deltas.push(d),
    });

    assert.equal(server.requests.length, 1);
    const req = server.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer sk-test');
    assert.match(req.headers['content-type'], /application\/json/);
    assert.equal(req.body.model, 'gpt-test');
    assert.equal(req.body.stream, true);
    assert.deepEqual(req.body.stream_options, { include_usage: true });
    assert.equal(req.body.max_completion_tokens, 300);
    assert.equal('max_tokens' in req.body, false);
    assert.equal(req.body.temperature, 0.2);
    assert.deepEqual(req.body.messages, [
      { role: 'system', content: 'You are terse.' },
      { role: 'user', content: 'Read a.txt' },
      {
        role: 'assistant',
        content: 'Sure.',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'hello' },
      { role: 'user', content: 'Now summarize.' },
    ]);
    assert.deepEqual(req.body.tools, [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
      {
        type: 'function',
        function: { name: 'list_files', description: 'List files', parameters: { type: 'object', properties: {} } },
      },
    ]);

    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'Hello from GPT' }],
      stopReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    assert.equal(deltas.length, 2);
    assert.equal(deltas.join(''), 'Hello from GPT');
  } finally {
    await server.close();
  }
});

test('OpenAIProvider uses max_tokens for custom servers and omits auth when no key is set', async () => {
  const server = await startServer(async (entry, res) => {
    writeOpenAIChunks(res, openaiTextChunks('custom ok'));
  });
  try {
    const settings = customSettings(server, { apiKey: '', maxTokens: 120, temperature: 0 });
    const provider = new OpenAIProvider(settings);
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    const req = server.requests[0];
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.body.max_tokens, 120);
    assert.equal('max_completion_tokens' in req.body, false);
    assert.equal(req.body.temperature, 0);
    assert.equal('stream_options' in req.body, true);
    assert.equal(result.content[0].text, 'custom ok');
  } finally {
    await server.close();
  }
});

test('OpenAIProvider honors the configurable max tokens field and temperature omission', async () => {
  const server = await startServer(async (entry, res) => {
    writeOpenAIChunks(res, openaiTextChunks('ok'));
  });
  try {
    const withField = new OpenAIProvider(serverSettings(server, { maxTokensField: 'max_tokens', temperature: null, maxTokens: 777 }));
    await withField.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
    assert.equal(server.requests[0].body.max_tokens, 777);
    assert.equal('max_completion_tokens' in server.requests[0].body, false);
    assert.equal('temperature' in server.requests[0].body, false);
  } finally {
    await server.close();
  }
});

test('OpenAIProvider accumulates tool call deltas across chunks and reports parse problems', async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me check. ' } }] },
    { choices: [{ index: 0, delta: { content: [{ type: 'text', text: 'Thinking...' }] } }] },
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'grep', arguments: '' } }] },
        },
      ],
    },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: { pattern: 'x', literal: true } } }] } }] },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 2, id: 'call_c', type: 'function', function: { name: 'broken', arguments: '{"x":' } }] },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 3, id: 'call_d', type: 'function', function: { name: 'nonobj', arguments: '[1,2]' } }] },
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 111, completion_tokens: 22 } },
  ];
  const server = await startServer(async (entry, res) => writeOpenAIChunks(res, chunks));
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    const deltas = [];
    const result = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['Let me check. ', 'Thinking...']);
    assert.equal(result.stopReason, 'tool_calls');
    assert.deepEqual(result.usage, { inputTokens: 111, outputTokens: 22 });
    assert.equal(result.content.length, 5);
    assert.deepEqual(result.content[0], { type: 'text', text: 'Let me check. Thinking...' });
    assert.deepEqual(result.content[1], { type: 'tool_use', id: 'call_a', name: 'read_file', input: { path: 'a.txt' } });
    assert.deepEqual(result.content[2], { type: 'tool_use', id: 'call_b', name: 'grep', input: { pattern: 'x', literal: true } });
    assert.equal(result.content[3].name, 'broken');
    assert.deepEqual(result.content[3].input, {});
    assert.match(result.content[3]._parse_error, /Invalid JSON in tool arguments/);
    assert.equal(result.content[4].name, 'nonobj');
    assert.deepEqual(result.content[4].input, {});
    assert.match(result.content[4]._parse_error, /must be a JSON object/);
  } finally {
    await server.close();
  }
});

test('OpenAIProvider handles tool call helper chunks, missing ids, and index fallbacks', async () => {
  const calls = [
    { id: 'call_1', name: 'read_file', args: { path: 'a' } },
    { id: 'call_2', name: 'grep', args: '{"pattern":"z"}' },
  ];
  const server = await startServer(async (entry, res) => writeOpenAIChunks(res, openaiToolChunks(calls)));
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    assert.equal(result.stopReason, 'tool_calls');
    assert.deepEqual(result.content, [
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a' } },
      { type: 'tool_use', id: 'call_2', name: 'grep', input: { pattern: 'z' } },
    ]);
    assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 30 });
  } finally {
    await server.close();
  }

  // A tool call without an id, name-less deltas, and missing arguments still yield a usable block.
  const weird = [
    { choices: [{ index: 3, delta: { tool_calls: [{ function: { arguments: '' } }] } }] },
    { choices: [{ message: { content: 'from-message', tool_calls: [{ id: 'x', function: { name: 'n', args: 1 } }] } }] },
  ];
  const server2 = await startServer(async (entry, res) => writeOpenAIChunks(res, [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'noargs', arguments: '' } }] } }] }]));
  try {
    const provider = new OpenAIProvider(serverSettings(server2));
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    assert.deepEqual(result.content, [{ type: 'tool_use', id: 'call_1', name: 'noargs', input: {} }]);
    assert.equal('_parse_error' in result.content[0], false);
  } finally {
    await server2.close();
  }

  const server3 = await startServer(async (entry, res) => writeOpenAIChunks(res, weird));
  try {
    const provider = new OpenAIProvider(serverSettings(server3));
    const deltas = [];
    const result = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['from-message']);
    assert.equal(result.content[0].text, 'from-message');
    // The second chunk carries a full `message` (with id, name, and non-string args).
    assert.deepEqual(result.content[1], { type: 'tool_use', id: 'x', name: 'n', input: {} });
    assert.equal('_parse_error' in result.content[1], false);
    assert.equal(result.usage.inputTokens, 0);
    assert.equal(result.usage.outputTokens, 0);
    assert.equal(result.stopReason, 'stop');
  } finally {
    await server3.close();
  }
});

test('OpenAIProvider supports input_tokens usage aliases and the last usage chunk wins', async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { content: 'x' } }], usage: { input_tokens: 5, output_tokens: 2 } },
    { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 50, completion_tokens: 25 } },
  ];
  const server = await startServer(async (entry, res) => writeOpenAIChunks(res, chunks));
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] });
    assert.equal(result.stopReason, 'length');
    assert.deepEqual(result.usage, { inputTokens: 50, outputTokens: 25 });
  } finally {
    await server.close();
  }
});

test('OpenAIProvider surfaces in-stream error payloads', async () => {
  const server = await startServer(async (entry, res) => {
    writeOpenAIChunks(res, [
      { choices: [{ index: 0, delta: { content: 'partial' } }] },
      { error: { message: 'boom', type: 'server_error', code: 'internal' } },
    ]);
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.code, 'STREAM_ERROR');
        assert.equal(err.type, 'server_error');
        assert.equal(err.retryable, false);
        assert.match(err.message, /Provider stream error: boom/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('OpenAIProvider rejects empty and non-JSON streams with EMPTY_STREAM', async () => {
  let mode = 'done-only';
  const server = await startServer(async (entry, res) => {
    if (mode === 'done-only') {
      writeOpenAIChunks(res, [], { done: true });
    } else if (mode === 'empty') {
      sseHead(res);
      res.end();
    } else {
      writeOpenAIChunks(res, ['not-json-at-all'], { done: true });
    }
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    for (const m of ['done-only', 'empty', 'garbage']) {
      mode = m;
      await assert.rejects(
        () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
        (err) => err instanceof ProviderError && err.code === 'EMPTY_STREAM' && err.retryable === true,
      );
    }
  } finally {
    await server.close();
  }
});

test('OpenAIProvider retries without stream_options when the server rejects it', async () => {
  const server = await startServer(async (entry, res) => {
    if (entry.body && entry.body.stream_options) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unsupported parameter: stream_options', type: 'invalid_request_error' } }));
      return;
    }
    writeOpenAIChunks(res, openaiTextChunks('fallback ok'));
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server, { maxTokens: 99 }));
    const result = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    assert.equal(result.content[0].text, 'fallback ok');
    assert.equal(server.requests.length, 2);
    assert.deepEqual(server.requests[0].body.stream_options, { include_usage: true });
    assert.equal('stream_options' in server.requests[1].body, false);
    assert.equal(server.requests[1].body.max_completion_tokens, 99);
    assert.equal(server.requests[1].body.stream, true);
  } finally {
    await server.close();
  }
});

test('OpenAIProvider does not retry unrelated 400 errors', async () => {
  const server = await startServer(async (entry, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Unsupported parameter: max_tokens' } }));
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
      (err) => err instanceof ProviderError && err.status === 400 && err.retryable === false && /Unsupported parameter: max_tokens/.test(err.message),
    );
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('OpenAIProvider decodes full JSON responses and errors', async () => {
  let mode = 'full';
  const server = await startServer(async (entry, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'full') {
      res.end(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'Full answer',
                tool_calls: [
                  { id: 'call_full', type: 'function', function: { name: 'read_file', arguments: '{"path":"x.txt"}' } },
                  { id: 'call_obj', type: 'function', function: { name: 'grep', arguments: { pattern: 'a' } } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 6 },
        }),
      );
    } else if (mode === 'array-content') {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }, finish_reason: 'function_call' }],
        }),
      );
    } else if (mode === 'error') {
      res.end(JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }));
    } else {
      res.end('<html>not json</html>');
    }
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    const deltas = [];
    const full = await provider.stream({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['Full answer']);
    assert.deepEqual(full, {
      content: [
        { type: 'text', text: 'Full answer' },
        { type: 'tool_use', id: 'call_full', name: 'read_file', input: { path: 'x.txt' } },
        { type: 'tool_use', id: 'call_obj', name: 'grep', input: { pattern: 'a' } },
      ],
      stopReason: 'tool_calls',
      usage: { inputTokens: 5, outputTokens: 6 },
    });

    mode = 'array-content';
    const arrayResult = await provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
    assert.equal(arrayResult.content[0].text, 'AB');
    assert.equal(arrayResult.stopReason, 'tool_calls');

    mode = 'error';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err instanceof ProviderError && err.code === 'STREAM_ERROR' && /bad request/.test(err.message),
    );

    mode = 'html';
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => err instanceof ProviderError && err.code === 'BAD_RESPONSE' && /non-JSON response/.test(err.message) && /\/v1/.test(err.hint),
    );
  } finally {
    await server.close();
  }
});

test('OpenAIProvider reports HTTP 401 with the API key hint and does not retry', async () => {
  const server = await startServer(async (entry, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  });
  try {
    const provider = new OpenAIProvider(serverSettings(server));
    await assert.rejects(
      () => provider.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.status, 401);
        assert.equal(err.retryable, false);
        assert.match(err.hint, /OPENAI_API_KEY/);
        assert.match(err.message, /Authentication failed \(401\): Incorrect API key provided/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('OpenAIProvider honors a pre-aborted signal without making a request', async () => {
  const server = await startServer(async (entry, res) => writeOpenAIChunks(res, openaiTextChunks('never')));
  try {
    const provider = new OpenAIProvider(serverSettings(server));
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
