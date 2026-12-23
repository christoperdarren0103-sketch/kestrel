import { assertKeyPresent } from '../config.js';
import { KestrelError } from '../paths.js';
import {
  ProviderError,
  postStreaming,
  sseEvents,
  releaseResponse,
  joinUrl,
  contentTypeIsEventStream,
  isAbortError,
  createAbortError,
  throwIfAborted,
} from './http.js';

export function toOpenAIMessages(messages, system = '') {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const msg of messages || []) {
    const blocks = msg.content || [];
    if (msg.role === 'assistant') {
      const texts = [];
      const toolCalls = [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) texts.push(b.text);
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
          });
        }
      }
      const text = texts.join('\n\n');
      if (toolCalls.length > 0) {
        out.push({ role: 'assistant', content: text || null, tool_calls: toolCalls });
      } else if (text) {
        out.push({ role: 'assistant', content: text });
      }
      continue;
    }
    // User (or tool-result carrier) message.
    let parts = [];
    const flushParts = () => {
      if (parts.length === 0) return;
      const onlyText = parts.every((p) => p.type === 'text');
      out.push({ role: 'user', content: onlyText ? parts.map((p) => p.text).join('\n\n') : parts });
      parts = [];
    };
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        flushParts();
        const content = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: content || '(no output)' });
      } else if (b.type === 'text') {
        if (b.text) parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${b.mediaType};base64,${b.data}` },
        });
      }
    }
    flushParts();
  }
  return out;
}

function toOpenAITools(tools) {
  return (tools || []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters || { type: 'object', properties: {} },
    },
  }));
}

function parseToolArguments(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { input: {} };
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { input: parsed };
    return { input: {}, parseError: 'Tool arguments must be a JSON object.' };
  } catch (err) {
    return { input: {}, parseError: `Invalid JSON in tool arguments: ${err.message}` };
  }
}

function contentFromOpenAI(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && (p.text || p.content || '')))
      .filter(Boolean)
      .join('');
  }
  return '';
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return { inputTokens: 0, outputTokens: 0 };
  const input = u.prompt_tokens ?? u.input_tokens ?? 0;
  const output = u.completion_tokens ?? u.output_tokens ?? 0;
  return {
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
  };
}

function mapFinish(reason) {
  if (!reason) return 'stop';
  if (reason === 'function_call') return 'tool_calls';
  return reason;
}

function errorFromStreamPayload(err) {
  const message = (err && (err.message || err.code)) || 'The provider returned an error.';
  return new ProviderError(`Provider stream error: ${message}`, {
    status: 0,
    type: (err && err.type) || '',
    code: 'STREAM_ERROR',
    hint: '',
  });
}

export class OpenAIProvider {
  constructor(settings, { fetchImpl = fetch } = {}) {
    assertKeyPresent(settings);
    if (!settings.baseUrl) {
      throw new KestrelError(`${settings.preset?.label || 'This provider'} needs a baseUrl.`, {
        code: 'BAD_CONFIG',
        hint: 'Set it with `kestrel config set baseUrl <url>` (for custom servers, include the /v1 path).',
      });
    }
    this.settings = settings;
    this.fetchImpl = fetchImpl;
    this.label = settings.preset?.label || 'Provider';
  }

  _buildBody({ system, messages, tools, stream }) {
    const s = this.settings;
    const body = {
      model: s.model,
      messages: toOpenAIMessages(messages, system),
    };
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if (tools && tools.length > 0) body.tools = toOpenAITools(tools);
    const field = s.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
    if (s.maxTokens && s.maxTokens > 0) body[field] = s.maxTokens;
    if (typeof s.temperature === 'number') body.temperature = s.temperature;
    return body;
  }

  _headers() {
    const headers = { 'content-type': 'application/json' };
    if (this.settings.apiKey) headers.authorization = `Bearer ${this.settings.apiKey}`;
    return headers;
  }

  async _request(body, signal, onRetry) {
    const url = joinUrl(this.settings.baseUrl, 'chat/completions');
    const opts = {
      url,
      headers: this._headers(),
      body,
      signal,
      onRetry,
      providerLabel: this.label,
      apiKeyEnvName: this.settings.apiKeyEnvName,
      fetchImpl: this.fetchImpl,
    };
    try {
      return await postStreaming(opts);
    } catch (err) {
      const unsupportedStreamOptions =
        err instanceof ProviderError &&
        err.status === 400 &&
        body.stream_options &&
        /stream_options|include_usage/i.test(err.bodyText || err.message || '');
      if (unsupportedStreamOptions) {
        const retryBody = { ...body };
        delete retryBody.stream_options;
        return await postStreaming({ ...opts, body: retryBody });
      }
      throw err;
    }
  }

  async stream({ system, messages, tools = [], signal, onTextDelta = () => {}, onRetry = null }) {
    throwIfAborted(signal);
    const body = this._buildBody({ system, messages, tools, stream: true });
    let res = null;
    try {
      res = await this._request(body, signal, onRetry);
      if (!contentTypeIsEventStream(res)) {
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ProviderError(`${this.label} returned a non-JSON response.`, {
            code: 'BAD_RESPONSE',
            hint: 'Check that baseUrl points at the OpenAI-compatible API root (usually ending in /v1).',
            bodyText: text,
          });
        }
        return this._fromFullResponse(json, onTextDelta);
      }
      return await this._fromStream(res, signal, onTextDelta);
    } catch (err) {
      if (isAbortError(err)) throw err;
      throw err;
    } finally {
      if (res) releaseResponse(res);
    }
  }

  async _fromStream(res, signal, onTextDelta) {
    const toolStates = new Map();
    let text = '';
    let finishReason = null;
    let usage = { inputTokens: 0, outputTokens: 0 };
    let sawChunk = false;

    try {
      for await (const data of sseEvents(res.body, { signal })) {
        const payload = data.trim();
        if (!payload) continue;
        if (payload === '[DONE]') break;
        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        sawChunk = true;
        if (chunk && chunk.error) throw errorFromStreamPayload(chunk.error);
        if (chunk && chunk.usage) usage = normalizeUsage(chunk.usage);
        const choices = Array.isArray(chunk && chunk.choices) ? chunk.choices : [];
        const choice = choices.find((c) => (c.index ?? 0) === 0) || choices[0];
        if (!choice) continue;
        const delta = choice.delta || choice.message || {};
        const piece = contentFromOpenAI(delta.content);
        if (piece) {
          text += piece;
          onTextDelta(piece);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (let i = 0; i < delta.tool_calls.length; i++) {
            const tc = delta.tool_calls[i] || {};
            const idx = Number.isFinite(tc.index) ? tc.index : i;
            let st = toolStates.get(idx);
            if (!st) {
              st = { id: '', name: '', args: '' };
              toolStates.set(idx, st);
            }
            if (tc.id) st.id = tc.id;
            const fn = tc.function || {};
            if (fn.name && !st.name) st.name = fn.name;
            if (typeof fn.arguments === 'string') st.args += fn.arguments;
            else if (fn.arguments && typeof fn.arguments === 'object') st.args += JSON.stringify(fn.arguments);
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (signal && signal.aborted) throw createAbortError();
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`Lost connection to ${this.label} while streaming: ${err.message}`, {
        code: 'STREAM_INTERRUPTED',
        retryable: true,
        hint: 'Check your connection and try again.',
      });
    }

    if (!sawChunk) {
      throw new ProviderError(`${this.label} closed the stream without sending data.`, {
        code: 'EMPTY_STREAM',
        retryable: true,
        hint: 'Try again, or check that baseUrl is correct.',
      });
    }

    const content = [];
    if (text) content.push({ type: 'text', text });
    const sortedTools = [...toolStates.entries()].sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < sortedTools.length; i++) {
      const [, st] = sortedTools[i];
      const { input, parseError } = parseToolArguments(st.args);
      const block = {
        type: 'tool_use',
        id: st.id || `call_${i + 1}`,
        name: st.name || '',
        input,
      };
      if (parseError) block._parse_error = parseError;
      content.push(block);
    }
    return { content, stopReason: mapFinish(finishReason), usage };
  }

  _fromFullResponse(json, onTextDelta) {
    if (json && json.error) throw errorFromStreamPayload(json.error);
    const choices = Array.isArray(json && json.choices) ? json.choices : [];
    const choice = choices[0] || {};
    const message = choice.message || {};
    const content = [];
    const text = contentFromOpenAI(message.content);
    if (text) {
      onTextDelta(text);
      content.push({ type: 'text', text });
    }
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i] || {};
      const fn = tc.function || {};
      const rawArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      const { input, parseError } = parseToolArguments(rawArgs);
      const block = {
        type: 'tool_use',
        id: tc.id || `call_${i + 1}`,
        name: fn.name || '',
        input,
      };
      if (parseError) block._parse_error = parseError;
      content.push(block);
    }
    return {
      content,
      stopReason: mapFinish(choice.finish_reason),
      usage: normalizeUsage(json && json.usage),
    };
  }
}
