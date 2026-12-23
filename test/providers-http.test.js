import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ProviderError,
  createAbortError,
  isAbortError,
  throwIfAborted,
  sleep,
  sseEvents,
  httpErrorFromResponse,
  parseRetryAfter,
  releaseResponse,
  postStreaming,
  joinUrl,
  contentTypeIsEventStream,
} from '../src/providers/http.js';
import { sleep as delay } from '../scripts/test-helpers.js';

async function collect(iterable) {
  const out = [];
  for await (const value of iterable) out.push(value);
  return out;
}

async function* chunked(parts) {
  for (const part of parts) yield typeof part === 'string' ? Buffer.from(part, 'utf8') : part;
}

function fakeResponse(status, body = {}, headers = {}) {
  const isString = typeof body === 'string';
  return new Response(isString ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': isString ? 'text/plain' : 'application/json', ...headers },
  });
}

test('abort helpers create and recognize abort errors', () => {
  const err = createAbortError();
  assert.equal(err.name, 'AbortError');
  assert.equal(err.code, 'ABORTED');
  assert.equal(isAbortError(err), true);
  assert.equal(isAbortError({ name: 'AbortError' }), true);
  assert.equal(isAbortError({ code: 'ABORTED' }), true);
  assert.equal(isAbortError(new Error('nope')), false);
  assert.equal(isAbortError(null), false);

  assert.throws(() => throwIfAborted(AbortSignal.abort()), (e) => isAbortError(e));
  assert.doesNotThrow(() => throwIfAborted(new AbortController().signal));
  assert.doesNotThrow(() => throwIfAborted(null));
});

test('sleep resolves after the delay and rejects when aborted', async () => {
  const start = Date.now();
  await sleep(5);
  assert.ok(Date.now() - start >= 2);

  const controller = new AbortController();
  const pending = sleep(5000, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, (err) => isAbortError(err));

  await assert.rejects(sleep(10, AbortSignal.abort()), (err) => isAbortError(err));
});

test('sseEvents parses data fields, skips comments, joins multi-line data, and handles CRLF', async () => {
  const body = [
    ': keepalive comment',
    'event: message',
    'id: 1',
    'data: first',
    '',
    'data: line one',
    'data: line two',
    '',
    '\r',
    'data: crlf value',
    '\r\n\r\n',
    'retry: 1000',
    'data:no-leading-space',
    '',
    'data: trailing without blank line',
  ].join('\n');
  const got = await collect(sseEvents(new Response(body).body));
  assert.deepEqual(got, ['first', 'line one\nline two', 'crlf value', 'no-leading-space', 'trailing without blank line']);
});

test('sseEvents handles arbitrary chunk splits including multi-byte characters and CRLF boundaries', async () => {
  const full = Buffer.from('data: h\u00e9llo \u2713\n\ndata: second\r\n\r\ndata: tail', 'utf8');
  // Split in the middle of the two-byte é and between \r and \n.
  const cuts = [0, 8, 9, 13, 15, 16, 33, full.length];
  const parts = [];
  for (let i = 1; i < cuts.length; i++) {
    if (cuts[i] > cuts[i - 1]) parts.push(full.subarray(cuts[i - 1], cuts[i]));
  }
  const got = await collect(sseEvents(chunked(parts)));
  assert.deepEqual(got, ['h\u00e9llo \u2713', 'second', 'tail']);
});

test('sseEvents accepts async iterable bodies, yields as soon as an event is complete, and handles empty input', async () => {
  async function* source() {
    yield 'data: one\n\n';
    yield 'data: two\n\n';
  }
  assert.deepEqual(await collect(sseEvents(source())), ['one', 'two']);
  assert.deepEqual(await collect(sseEvents(new Response('').body)), []);
  assert.deepEqual(await collect(sseEvents(null)), []);
  // A data field with no value is still an event with an empty payload.
  assert.deepEqual(await collect(sseEvents(new Response('data\n\n').body)), ['']);
});

test('sseEvents yields incrementally before the stream ends', async () => {
  let close;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: early\n\n'));
      close = () => {
        controller.enqueue(new TextEncoder().encode('data: late\n\n'));
        controller.close();
      };
    },
  });
  const iterator = sseEvents(stream)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value, 'early');
  let done = false;
  const second = iterator.next().then((r) => {
    done = true;
    return r;
  });
  await delay(10);
  assert.equal(done, false, 'second event should wait for more data');
  close();
  const secondResult = await second;
  assert.equal(secondResult.value, 'late');
  const end = await iterator.next();
  assert.equal(end.done, true);
});

test('sseEvents rejects unreadable bodies with BAD_STREAM and honors abort signals', async () => {
  await assert.rejects(
    () => collect(sseEvents({})),
    (err) => err instanceof ProviderError && err.code === 'BAD_STREAM',
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => collect(sseEvents(new Response('data: x\n\n').body, { signal: controller.signal })),
    (err) => isAbortError(err),
  );

  // An abort while waiting on the body propagates as an AbortError.
  const slow = new AbortController();
  const abortableBody = {
    [Symbol.asyncIterator]() {
      let n = 0;
      return {
        next() {
          n += 1;
          if (n === 1) return Promise.resolve({ value: 'data: first\n\n', done: false });
          return new Promise((_resolve, reject) => {
            slow.signal.addEventListener('abort', () => reject(createAbortError()), { once: true });
          });
        },
        return() {
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
  const iterator = sseEvents(abortableBody, { signal: slow.signal })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value, 'first');
  const pending = iterator.next();
  slow.abort();
  await assert.rejects(() => pending, (err) => isAbortError(err));
});

test('httpErrorFromResponse maps status codes to actionable ProviderErrors', () => {
  const auth = httpErrorFromResponse(401, JSON.stringify({ error: { message: 'Incorrect API key', type: 'authentication_error', code: 'invalid_api_key' } }), {
    providerLabel: 'OpenAI',
    apiKeyEnvName: 'OPENAI_API_KEY',
  });
  assert.ok(auth instanceof ProviderError);
  assert.equal(auth.status, 401);
  assert.equal(auth.type, 'authentication_error');
  assert.equal(auth.code, 'invalid_api_key');
  assert.equal(auth.retryable, false);
  assert.equal(auth.message, 'Authentication failed (401): Incorrect API key');
  assert.match(auth.hint, /OPENAI_API_KEY/);
  assert.ok(auth.bodyText.includes('Incorrect API key'));

  const forbidden = httpErrorFromResponse(403, '');
  assert.equal(forbidden.message, 'Authentication failed (403)');
  assert.equal(forbidden.hint, 'Check your API key or run `kestrel setup`.');

  const notFound = httpErrorFromResponse(404, JSON.stringify({ error: { message: 'model not found' } }), {
    providerLabel: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
  });
  assert.equal(notFound.message, 'Not found (404): model not found');
  assert.match(notFound.hint, /https:\/\/api\.deepseek\.com\/v1/);
  assert.equal(notFound.retryable, false);

  const context = httpErrorFromResponse(400, JSON.stringify({ error: { message: 'This model has a maximum context length of 8000 tokens' } }));
  assert.equal(context.message, 'Request rejected (400): This model has a maximum context length of 8000 tokens');
  assert.match(context.hint, /\/compact/);
  assert.equal(context.retryable, false);

  const context2 = httpErrorFromResponse(422, 'prompt is too long: please reduce the length');
  assert.match(context2.hint, /\/compact/);

  const plain400 = httpErrorFromResponse(400, 'unexpected field foo');
  assert.equal(plain400.message, 'Request rejected (400): unexpected field foo');
  assert.match(plain400.hint, /\/status/);

  const rate = httpErrorFromResponse(429, JSON.stringify({ error: { message: 'slow down' } }), { providerLabel: 'Groq' });
  assert.equal(rate.message, 'Rate limited (429): slow down');
  assert.equal(rate.retryable, true);
  assert.match(rate.hint, /Wait a moment/);

  const overloaded = httpErrorFromResponse(529, JSON.stringify({ error: { message: 'busy' } }), { providerLabel: 'Anthropic' });
  assert.equal(overloaded.message, 'Anthropic is overloaded (529): busy');
  assert.equal(overloaded.retryable, true);
  assert.match(overloaded.hint, /busy/);

  const server = httpErrorFromResponse(503, '');
  assert.equal(server.message, 'Provider error (503)');
  assert.equal(server.retryable, true);

  const teapot = httpErrorFromResponse(418, 'short and stout');
  assert.equal(teapot.message, 'Request failed (418): short and stout');
  assert.equal(teapot.retryable, false);
});

test('httpErrorFromResponse parses varied error body shapes', () => {
  // Top-level error string.
  assert.equal(httpErrorFromResponse(400, JSON.stringify({ error: 'bad things' })).message, 'Request rejected (400): bad things');
  // Flat JSON with message/type/code.
  const flat = httpErrorFromResponse(400, JSON.stringify({ message: 'flat message', type: 'invalid_request_error', code: 42 }));
  assert.equal(flat.message, 'Request rejected (400): flat message');
  assert.equal(flat.type, 'invalid_request_error');
  assert.equal(flat.code, '42');
  // Non-JSON text is truncated.
  const longText = 'x'.repeat(700);
  const truncated = httpErrorFromResponse(500, longText);
  assert.equal(truncated.message.length, 'Provider error (500): '.length + 500);
  // Empty error object falls back to the raw body and then to HTTP status.
  const raw = httpErrorFromResponse(400, '{"error":{}}');
  assert.equal(raw.message, 'Request rejected (400): {"error":{}}');
  const empty = httpErrorFromResponse(409, '   ');
  assert.equal(empty.message, 'Request failed (409)');
  assert.equal(empty.code, 'HTTP_ERROR');
});

test('parseRetryAfter parses seconds, HTTP dates, and bounds the delay', () => {
  assert.equal(parseRetryAfter(null, 500), 500);
  assert.equal(parseRetryAfter('', 500), 500);
  assert.equal(parseRetryAfter('0', 500), 0);
  assert.equal(parseRetryAfter('2', 500), 2000);
  assert.equal(parseRetryAfter('1.5', 500), 1500);
  assert.equal(parseRetryAfter('120', 500), 15000);
  assert.equal(parseRetryAfter('-3', 500), 0);
  assert.equal(parseRetryAfter('soon', 500), 500);
  const future = new Date(Date.now() + 5000).toUTCString();
  const ms = parseRetryAfter(future, 500);
  assert.ok(ms >= 0 && ms <= 5000, `unexpected delay ${ms}`);
  const past = new Date(Date.now() - 60000).toUTCString();
  assert.equal(parseRetryAfter(past, 500), 0);
});

test('joinUrl and contentTypeIsEventStream behave predictably', () => {
  assert.equal(joinUrl('http://localhost:1234/v1/', '/chat/completions'), 'http://localhost:1234/v1/chat/completions');
  assert.equal(joinUrl('http://localhost:1234/v1', 'messages'), 'http://localhost:1234/v1/messages');
  assert.equal(contentTypeIsEventStream(new Response('', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })), true);
  assert.equal(contentTypeIsEventStream(new Response('', { headers: { 'content-type': 'application/json' } })), false);
  assert.equal(contentTypeIsEventStream(null), false);
  assert.equal(releaseResponse(null), undefined);
  assert.equal(releaseResponse({}), undefined);
  let detached = 0;
  releaseResponse({ [Symbol.for('nope')]: () => {} });
  const res = { detach: () => detached++, };
  // Only the internal symbol is called; arbitrary properties are ignored.
  releaseResponse(res);
  assert.equal(detached, 0);
});

test('postStreaming returns the response on success and sends JSON', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return fakeResponse(200, { ok: true });
  };
  const res = await postStreaming({
    url: 'http://example.test/v1/chat',
    headers: { 'x-test': '1' },
    body: { a: 1 },
    fetchImpl,
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://example.test/v1/chat');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.headers, { 'x-test': '1' });
  assert.equal(calls[0].init.body, '{"a":1}');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  releaseResponse(res);
});

test('postStreaming retries transient failures and reports each retry', async () => {
  let attempts = 0;
  const retries = [];
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) return fakeResponse(500, { error: { message: 'boom' } }, { 'retry-after': '0' });
    if (attempts === 2) return fakeResponse(429, { error: { message: 'slow' } }, { 'retry-after': '0' });
    return fakeResponse(200, { ok: true });
  };
  const res = await postStreaming({
    url: 'http://example.test',
    headers: {},
    body: {},
    fetchImpl,
    onRetry: (info) => retries.push(info),
  });
  assert.equal(res.status, 200);
  assert.equal(attempts, 3);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].attempt, 1);
  assert.equal(retries[0].maxRetries, 2);
  assert.equal(retries[0].delayMs, 0);
  assert.equal(retries[0].error.status, 500);
  assert.equal(retries[1].attempt, 2);
  assert.equal(retries[1].error.status, 429);
});

test('postStreaming stops after maxRetries and throws the last error', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return fakeResponse(503, { error: { message: 'down' } }, { 'retry-after': '0' });
  };
  await assert.rejects(
    () => postStreaming({ url: 'http://example.test', headers: {}, body: {}, fetchImpl, maxRetries: 2, providerLabel: 'TestCo' }),
    (err) => err instanceof ProviderError && err.status === 503 && err.retryable === true && /TestCo error \(503\): down/.test(err.message),
  );
  assert.equal(attempts, 3);
});

test('postStreaming does not retry client errors such as 400 or 401', async () => {
  let attempts = 0;
  const notFoundBody = { error: { message: 'maximum context length exceeded' } };
  const fetchImpl = async () => {
    attempts += 1;
    return fakeResponse(400, notFoundBody, { 'retry-after': '0' });
  };
  await assert.rejects(
    () => postStreaming({ url: 'http://example.test/v1/chat', headers: {}, body: {}, fetchImpl, maxRetries: 2 }),
    (err) => err.status === 400 && err.retryable === false && /\/compact/.test(err.hint),
  );
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(
    () => postStreaming({
      url: 'http://example.test/v1/chat',
      headers: {},
      body: {},
      fetchImpl: async () => {
        attempts += 1;
        return fakeResponse(401, { error: { message: 'bad key' } });
      },
      maxRetries: 2,
      apiKeyEnvName: 'TEST_API_KEY',
    }),
    (err) => err.status === 401 && /TEST_API_KEY/.test(err.hint),
  );
  assert.equal(attempts, 1);
});

test('postStreaming includes the URL in 404 hints', async () => {
  await assert.rejects(
    () => postStreaming({
      url: 'http://example.test/v1/chat/completions',
      headers: {},
      body: {},
      fetchImpl: async () => fakeResponse(404, { error: { message: 'nope' } }),
      maxRetries: 0,
    }),
    (err) => err.status === 404 && err.hint.includes('http://example.test/v1/chat/completions'),
  );
});

test('postStreaming wraps network failures and honors retryable flags', async () => {
  let attempts = 0;
  const refused = async () => {
    attempts += 1;
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    throw Object.assign(new TypeError('fetch failed'), { cause });
  };
  await assert.rejects(
    () => postStreaming({ url: 'http://127.0.0.1:9/v1', headers: {}, body: {}, fetchImpl: refused, providerLabel: 'Ollama', maxRetries: 0 }),
    (err) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'ECONNREFUSED');
      assert.equal(err.retryable, true);
      assert.equal(err.message, 'Could not reach Ollama at http://127.0.0.1:9/v1.');
      assert.match(err.hint, /Is the server running/);
      return true;
    },
  );
  assert.equal(attempts, 1);

  const dns = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
  };
  await assert.rejects(
    () => postStreaming({ url: 'https://nowhere.invalid', headers: {}, body: {}, fetchImpl: dns, maxRetries: 0 }),
    (err) => err.code === 'ENOTFOUND' && /internet connection and the base URL/.test(err.hint),
  );

  // A non-network error is reported without retrying.
  let oddAttempts = 0;
  await assert.rejects(
    () => postStreaming({
      url: 'http://example.test',
      headers: {},
      body: {},
      maxRetries: 2,
      fetchImpl: async () => {
        oddAttempts += 1;
        throw new Error('something odd');
      },
    }),
    (err) => err.code === 'NETWORK' && err.retryable === false && /Network error talking to Provider: something odd/.test(err.message),
  );
  assert.equal(oddAttempts, 1);
});

test('postStreaming retries retryable network failures with maxRetries > 0', async () => {
  let attempts = 0;
  const retries = [];
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) });
    }
    return fakeResponse(200, { ok: true });
  };
  // Avoid waiting on the default 500ms backoff by having onRetry observe the attempt.
  const res = await postStreaming({
    url: 'http://example.test',
    headers: {},
    body: {},
    fetchImpl: flaky,
    maxRetries: 1,
    onRetry: (info) => retries.push(info),
  });
  assert.equal(res.status, 200);
  assert.equal(attempts, 2);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].error.code, 'ECONNRESET');
});

test('postStreaming times out when response headers never arrive', async () => {
  let attempts = 0;
  const hangingFetch = (_url, { signal }) => {
    attempts += 1;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  await assert.rejects(
    () => postStreaming({
      url: 'http://example.test',
      headers: {},
      body: {},
      fetchImpl: hangingFetch,
      headerTimeoutMs: 30,
      maxRetries: 0,
      providerLabel: 'SlowCo',
    }),
    (err) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'TIMEOUT');
      assert.equal(err.retryable, true);
      assert.match(err.message, /Timed out waiting for SlowCo/);
      assert.match(err.hint, /took too long/);
      return true;
    },
  );
  assert.equal(attempts, 1);
});

test('postStreaming honors caller abort before and during a request', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return fakeResponse(200, {});
  };
  await assert.rejects(
    () => postStreaming({ url: 'http://example.test', headers: {}, body: {}, fetchImpl, signal: AbortSignal.abort() }),
    (err) => isAbortError(err),
  );
  assert.equal(called, 0);

  const controller = new AbortController();
  let seenSignal = null;
  const abortableFetch = (_url, { signal }) => {
    seenSignal = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      setTimeout(() => controller.abort(), 10);
    });
  };
  const pending = postStreaming({
    url: 'http://example.test',
    headers: {},
    body: {},
    fetchImpl: abortableFetch,
    signal: controller.signal,
    maxRetries: 2,
  });
  await assert.rejects(() => pending, (err) => isAbortError(err));
  assert.equal(seenSignal.aborted, true);
});

test('postStreaming ignores errors thrown by the onRetry callback', async () => {
  let attempts = 0;
  const res = await postStreaming({
    url: 'http://example.test',
    headers: {},
    body: {},
    maxRetries: 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return fakeResponse(500, { error: { message: 'x' } }, { 'retry-after': '0' });
      return fakeResponse(200, {});
    },
    onRetry: () => {
      throw new Error('callback exploded');
    },
  });
  assert.equal(res.status, 200);
  assert.equal(attempts, 2);
});
