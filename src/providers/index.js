import { AnthropicProvider } from './anthropic.js';
import { OpenAIProvider } from './openai.js';

export { ProviderError, isAbortError, createAbortError } from './http.js';

export function createProvider(settings, opts = {}) {
  if (settings.protocol === 'anthropic') return new AnthropicProvider(settings, opts);
  if (settings.protocol === 'openai') return new OpenAIProvider(settings, opts);
  throw new Error(`Unsupported provider protocol: ${settings.protocol}`);
}
