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

export function toAnthropicMessages(messages) {
  const out = [];
  for (const msg of messages || []) {
    const blocks = [];
    for (const block of msg.content || []) {
      if (block.type === 'text') {
        if (block.text) blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'image') {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: block.mediaType, data: block.data },
        });
      } else if (block.type === 'tool_use') {
        blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input || {} });
      } else if (block.type === 'tool_result') {
        const content = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
        blocks.push({
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          content: content || '(no output)',
          ...(block.is_error ? { is_error: true } : {}),
        });
      }
    }
    if (blocks.length > 0) {
      const prev = out[out.length - 1];
      // Anthropic expects alternating roles. Tool-limit or interrupted flows
      // can leave consecutive user messages (tool results followed by a new
      // prompt), which are valid once merged into one user turn.
      if (prev && prev.role === msg.role) prev.content.push(...blocks);
      else out.push({ role: msg.role, content: blocks });
    }
  }
  return out;
}

function toAnthropicTools(tools) {
  return (tools || []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters || { type: 'object', properties: {} },
  }));
}

function parseToolInput(raw, initial) {
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { input: parsed };
      return { input: {}, parseError: 'Tool arguments must be a JSON object.' };
    } catch (err) {
      return { input: {}, parseError: `Invalid JSON in tool arguments: ${err.message}` };
    }
  }
  if (initial && typeof initial === 'object' && !Array.isArray(initial)) return { input: initial };
  return { input: {} };
}

function usageFrom(u, base = {}) {
  if (!u || typeof u !== 'object') return base;
  // Anthropic reports cache reads/writes separately from input_tokens. Count
  // them as input so context accounting matches what was actually sent.
  const cache = (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const rawInput = Number.isFinite(u.input_tokens) ? u.input_tokens + cache : (cache > 0 ? cache : undefined);
  const output = u.output_tokens;
  return {
    inputTokens: Number.isFinite(rawInput) ? rawInput : base.inputTokens || 0,
    outputTokens: Number.isFinite(output) ? output : base.outputTokens || 0,
  };
}

function streamErrorFrom(errObj) {
  const type = (errObj && errObj.type) || 'stream_error';
  const message = (errObj && errObj.message) || 'The model stream returned an error.';
  const overloaded = type === 'overloaded_error' || type === 'api_error';
  return new ProviderError(`Anthropic stream error: ${message}`, {
    type,
    code: 'STREAM_ERROR',
    retryable: overloaded,
    hint: overloaded ? 'The provider had a temporary problem. Try again in a moment.' : '',
  });
}

export class AnthropicProvider {
  constructor(settings, { fetchImpl = fetch } = {}) {
    assertKeyPresent(settings);
    if (!settings.baseUrl) {
      throw new KestrelError('Anthropic provider needs a baseUrl.', {
        code: 'BAD_CONFIG',
        hint: 'Set it with `kestrel config set baseUrl https://api.anthropic.com/v1`.',
      });
    }
    this.settings = settings;
    this.fetchImpl = fetchImpl;
    this.label = settings.preset?.label || 'Anthropic';
  }

  async stream({ system, messages, tools = [], signal, onTextDelta = () => {}, onRetry = null }) {
    throwIfAborted(signal);
    const s = this.settings;
    const url = joinUrl(s.baseUrl, 'messages');
    const headers = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (s.apiKey) headers['x-api-key'] = s.apiKey;
    const body = {
      model: s.model,
      max_tokens: s.maxTokens || 8192,
      messages: toAnthropicMessages(messages),
      stream: true,
    };
    if (system) body.system = system;
    if (tools.length > 0) body.tools = toAnthropicTools(tools);
    if (typeof s.temperature === 'number') body.temperature = s.temperature;

    let res = null;
    try {
      res = await postStreaming({
        url,
        headers,
        body,
        signal,
        onRetry,
        providerLabel: this.label,
        apiKeyEnvName: s.apiKeyEnvName,
        fetchImpl: this.fetchImpl,
      });
      if (!contentTypeIsEventStream(res)) {
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ProviderError(`${this.label} returned a non-JSON response.`, {
            code: 'BAD_RESPONSE',
            hint: 'Check that baseUrl points at the Anthropic API root (ending in /v1).',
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
    const states = new Map();
    let stopReason = null;
    let usage = { inputTokens: 0, outputTokens: 0 };
    let sawAny = false;

    try {
      for await (const data of sseEvents(res.body, { signal })) {
        if (!data || data === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }
        sawAny = true;
        const type = evt.type;
        if (type === 'message_start') {
          usage = usageFrom(evt.message && evt.message.usage, usage);
        } else if (type === 'content_block_start') {
          const index = Number.isFinite(evt.index) ? evt.index : states.size;
          const cb = evt.content_block || {};
          if (cb.type === 'text') {
            const text = cb.text || '';
            states.set(index, { type: 'text', text });
            if (text) onTextDelta(text);
          } else if (cb.type === 'tool_use') {
            states.set(index, {
              type: 'tool_use',
              id: cb.id || `call_${index}`,
              name: cb.name || '',
              inputJson: '',
              initialInput: cb.input,
            });
          } else {
            states.set(index, { type: cb.type || 'ignored' });
          }
        } else if (type === 'content_block_delta') {
          const index = Number.isFinite(evt.index) ? evt.index : 0;
          const st = states.get(index);
          const delta = evt.delta || {};
          if (delta.type === 'text_delta') {
            if (st && st.type === 'text') {
              const piece = delta.text || '';
              st.text += piece;
              if (piece) onTextDelta(piece);
            }
          } else if (delta.type === 'input_json_delta') {
            if (st && st.type === 'tool_use') st.inputJson += delta.partial_json || '';
          }
        } else if (type === 'content_block_stop') {
          // Finalization happens after the stream; nothing to do here.
        } else if (type === 'message_delta') {
          if (evt.delta && evt.delta.stop_reason) stopReason = evt.delta.stop_reason;
          usage = usageFrom(evt.usage, usage);
        } else if (type === 'message_stop') {
          break;
        } else if (type === 'error') {
          throw streamErrorFrom(evt.error);
        }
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

    const content = [];
    const sorted = [...states.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, st] of sorted) {
      if (st.type === 'text') {
        if (st.text) content.push({ type: 'text', text: st.text });
      } else if (st.type === 'tool_use') {
        const { input, parseError } = parseToolInput(st.inputJson, st.initialInput);
        const block = { type: 'tool_use', id: st.id, name: st.name, input };
        if (parseError) block._parse_error = parseError;
        content.push(block);
      }
    }
    if (!sawAny) {
      throw new ProviderError(`${this.label} closed the stream without sending data.`, {
        code: 'EMPTY_STREAM',
        retryable: true,
        hint: 'Try again, or check that baseUrl is correct.',
      });
    }
    return { content, stopReason: stopReason || 'end_turn', usage };
  }

  _fromFullResponse(json, onTextDelta) {
    if (json && json.type === 'error') throw streamErrorFrom(json.error);
    if (json && json.error && !json.content) throw streamErrorFrom(json.error);
    const content = [];
    for (const block of Array.isArray(json && json.content) ? json.content : []) {
      if (block.type === 'text') {
        if (block.text) {
          onTextDelta(block.text);
          content.push({ type: 'text', text: block.text });
        }
      } else if (block.type === 'tool_use') {
        const { input, parseError } = parseToolInput('', block.input);
        const out = { type: 'tool_use', id: block.id || `call_${content.length}`, name: block.name || '', input };
        if (parseError) out._parse_error = parseError;
        content.push(out);
      }
    }
    return {
      content,
      stopReason: (json && json.stop_reason) || 'end_turn',
      usage: usageFrom(json && json.usage),
    };
  }
}
