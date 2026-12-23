// Shared HTTP plumbing for model providers: SSE parsing, timeouts, retries and
// human-readable errors. Uses the built-in fetch available in Node 20+.

export class ProviderError extends Error {
  constructor(message, { status = 0, type = '', code = 'PROVIDER_ERROR', retryable = false, bodyText = '', hint = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.type = type;
    this.code = code;
    this.retryable = retryable;
    this.bodyText = bodyText;
    this.hint = hint;
  }
}

export function createAbortError(message = 'Interrupted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

export function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORTED');
}

export function throwIfAborted(signal) {
  if (signal && signal.aborted) throw createAbortError();
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(createAbortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (timer.unref) timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Parse a Server-Sent Events body into data payload strings (multi-line data is
// joined with newlines, comments and non-data fields are ignored).
export async function* sseEvents(body, { signal } = {}) {
  if (!body) return;
  let reader;
  let read;
  if (typeof body.getReader === 'function') {
    reader = body.getReader();
    read = () => reader.read();
  } else if (typeof body[Symbol.asyncIterator] === 'function') {
    reader = body[Symbol.asyncIterator]();
    read = () => reader.next();
  } else {
    throw new ProviderError('Response body is not readable.', { code: 'BAD_STREAM' });
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];
  const queue = [];

  const consumeLine = (line) => {
    if (line === '') {
      if (dataLines.length > 0) {
        queue.push(dataLines.join('\n'));
        dataLines = [];
      }
      return;
    }
    if (line.startsWith(':')) return;
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
  };

  try {
    while (true) {
      if (signal && signal.aborted) throw createAbortError();
      const { value, done } = await read();
      if (done) break;
      buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        consumeLine(line);
        if (queue.length) {
          while (queue.length) yield queue.shift();
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const raw of buffer.split('\n')) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        consumeLine(line);
      }
    }
    if (dataLines.length > 0) {
      queue.push(dataLines.join('\n'));
      dataLines = [];
    }
    while (queue.length) yield queue.shift();
  } finally {
    try {
      if (reader && typeof reader.releaseLock === 'function') reader.releaseLock();
      else if (reader && typeof reader.return === 'function') await reader.return();
    } catch {
      // ignore
    }
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

function parseErrorBody(bodyText) {
  const text = String(bodyText || '').trim();
  if (!text) return { message: '', type: '', code: '' };
  try {
    const json = JSON.parse(text);
    let err = json;
    if (json && typeof json === 'object') {
      if (typeof json.error === 'string') err = json.error;
      else if (json.error && typeof json.error === 'object') err = json.error;
    }
    let message = '';
    if (typeof err === 'string') message = err;
    else if (err && typeof err.message === 'string') message = err.message;
    let type = '';
    if (err && typeof err.type === 'string') type = err.type;
    else if (typeof json.type === 'string') type = json.type;
    let code = '';
    if (err && (typeof err.code === 'string' || typeof err.code === 'number')) code = String(err.code);
    return { message: message || text.slice(0, 500), type, code };
  } catch {
    return { message: text.slice(0, 500), type: '', code: '' };
  }
}

export function httpErrorFromResponse(status, bodyText, { providerLabel = 'Provider', apiKeyEnvName = '', baseUrl = '' } = {}) {
  const parsed = parseErrorBody(bodyText);
  const detail = parsed.message;
  const suffix = detail ? `: ${detail}` : '';
  const context = { status, type: parsed.type, code: parsed.code || 'HTTP_ERROR', bodyText: bodyText || '' };
  const isContext = /context[ _-]?(length|window)|too many tokens|maximum context|prompt is too long|reduce the length/i.test(detail);
  if (status === 401 || status === 403) {
    return new ProviderError(`Authentication failed (${status})${suffix}`, {
      ...context,
      hint: apiKeyEnvName
        ? `Check your API key. Set ${apiKeyEnvName} in your shell or run \`kestrel setup\`.`
        : 'Check your API key or run `kestrel setup`.',
    });
  }
  if (status === 404) {
    return new ProviderError(`Not found (404)${suffix}`, {
      ...context,
      hint: `Check the model id and base URL (${baseUrl}).`,
    });
  }
  if (status === 400 || status === 422) {
    return new ProviderError(`Request rejected (${status})${suffix}`, {
      ...context,
      hint: isContext
        ? 'The conversation may be too long. Run /compact to summarize it, or start fresh with /clear.'
        : 'The request was rejected. Check the model id and settings with /status or `kestrel setup`.',
    });
  }
  if (status === 429) {
    return new ProviderError(`Rate limited (429)${suffix}`, {
      ...context,
      retryable: true,
      hint: 'Wait a moment and retry, or check your plan limits and billing.',
    });
  }
  if (status === 529) {
    return new ProviderError(`${providerLabel} is overloaded (529)${suffix}`, {
      ...context,
      retryable: true,
      hint: 'The provider is busy. Try again shortly or switch models.',
    });
  }
  if (status >= 500) {
    return new ProviderError(`${providerLabel} error (${status})${suffix}`, { ...context, retryable: true });
  }
  return new ProviderError(`Request failed (${status})${suffix}`, context);
}

export function parseRetryAfter(value, fallbackMs) {
  if (!value) return fallbackMs;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.min(15000, secs * 1000));
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.min(15000, date - Date.now()));
  return fallbackMs;
}

const DETACH = Symbol('kestrel.detach');

export function releaseResponse(res) {
  if (res && typeof res[DETACH] === 'function') {
    try {
      res[DETACH]();
    } catch {
      // ignore
    }
  }
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
]);

function networkErrorMessage(err, { providerLabel, baseUrl }) {
  const cause = err && err.cause ? err.cause : err;
  const code = (cause && cause.code) || (err && err.code) || '';
  if (NETWORK_CODES.has(code) || /fetch failed/i.test(String(err && err.message))) {
    return new ProviderError(`Could not reach ${providerLabel} at ${baseUrl}.`, {
      code: code || 'NETWORK',
      retryable: true,
      hint: code === 'ENOTFOUND'
        ? 'Check your internet connection and the base URL.'
        : code === 'ECONNREFUSED'
          ? 'Is the server running? For local servers, start it or fix baseUrl with `kestrel config set baseUrl ...`.'
          : 'Check your internet connection and try again.',
    });
  }
  return new ProviderError(`Network error talking to ${providerLabel}: ${err.message}`, {
    code: code || 'NETWORK',
    retryable: false,
  });
}

// POST JSON and return the fetch Response once headers are OK. Handles header
// timeouts, transient failures, Retry-After, and abort signals.
export async function postStreaming({
  url,
  headers,
  body,
  signal,
  onRetry = null,
  maxRetries = 2,
  providerLabel = 'Provider',
  apiKeyEnvName = '',
  fetchImpl = fetch,
  headerTimeoutMs = 90000,
}) {
  let attempt = 0;
  while (true) {
    throwIfAborted(signal);
    const controller = new AbortController();
    let timedOut = false;
    const onUserAbort = () => {
      try {
        controller.abort(signal.reason);
      } catch {
        controller.abort();
      }
    };
    if (signal) {
      if (signal.aborted) throw createAbortError();
      signal.addEventListener('abort', onUserAbort, { once: true });
    }
    let headerTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, headerTimeoutMs);
    if (headerTimer.unref) headerTimer.unref();

    let res = null;
    let failure = null;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      failure = err;
    } finally {
      clearTimeout(headerTimer);
    }

    if (!failure) {
      // Keep the user abort listener attached so body streaming can be aborted;
      // it is removed by releaseResponse() when the caller is done.
      res[DETACH] = () => {
        if (signal) signal.removeEventListener('abort', onUserAbort);
      };
      if (signal && signal.aborted) {
        releaseResponse(res);
        throw createAbortError();
      }
      if (res.ok) return res;
    }

    if (signal) signal.removeEventListener('abort', onUserAbort);

    let error;
    if (failure) {
      if (signal && signal.aborted) throw createAbortError();
      if (timedOut) {
        error = new ProviderError(`Timed out waiting for ${providerLabel} (${Math.round(headerTimeoutMs / 1000)}s).`, {
          code: 'TIMEOUT',
          retryable: true,
          hint: 'The provider took too long to respond. Retrying may help; otherwise try another model or provider.',
        });
      } else {
        error = networkErrorMessage(failure, { providerLabel, baseUrl: url });
      }
    } else {
      let bodyText = '';
      try {
        bodyText = await res.text();
      } catch {
        // ignore body read failure
      }
      error = httpErrorFromResponse(res.status, bodyText, { providerLabel, apiKeyEnvName, baseUrl: url });
      error.retryable = RETRYABLE_STATUS.has(res.status) || error.retryable;
      if (res.status === 400 || res.status === 422) error.retryable = false;
    }

    if (!error.retryable || attempt >= maxRetries) throw error;
    const retryAfterHeader = res && res.headers ? res.headers.get('retry-after') : null;
    const backoff = Math.min(8000, 500 * 2 ** attempt + Math.floor(Math.random() * 200));
    const delayMs = parseRetryAfter(retryAfterHeader, backoff);
    attempt += 1;
    if (onRetry) {
      try {
        onRetry({ attempt, maxRetries, delayMs, error });
      } catch {
        // UI callbacks must never break a request.
      }
    }
    await sleep(delayMs, signal);
  }
}

export function joinUrl(base, suffix) {
  const b = String(base || '').replace(/\/+$/, '');
  const s = String(suffix || '').replace(/^\/+/, '');
  return `${b}/${s}`;
}

export function contentTypeIsEventStream(res) {
  const ct = res && res.headers ? res.headers.get('content-type') || '' : '';
  return /text\/event-stream/i.test(ct);
}
