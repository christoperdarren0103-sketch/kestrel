// Provider presets. Every value here is a default only: users can override
// provider, model, base URL, key, and token limits in ~/.config/kestrel/config.json.

export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    requiresKey: true,
    defaultModel: 'claude-sonnet-4-5',
    models: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1'],
    maxTokensField: 'max_tokens',
    description: 'Claude models via the native Messages API',
    keyHint: 'https://console.anthropic.com/settings/keys',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    requiresKey: true,
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1'],
    maxTokensField: 'max_completion_tokens',
    description: 'GPT models via the OpenAI API',
    keyHint: 'https://platform.openai.com/api-keys',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    requiresKey: true,
    defaultModel: 'anthropic/claude-sonnet-4.5',
    models: [
      'anthropic/claude-sonnet-4.5',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-chat-v3.1',
    ],
    maxTokensField: 'max_tokens',
    description: 'One key for hundreds of models',
    keyHint: 'https://openrouter.ai/keys',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    requiresKey: true,
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    maxTokensField: 'max_tokens',
    description: 'DeepSeek chat and reasoning models',
    keyHint: 'https://platform.deepseek.com/api_keys',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    requiresKey: true,
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'qwen/qwen3-32b'],
    maxTokensField: 'max_tokens',
    description: 'Fast inference on open models',
    keyHint: 'https://console.groq.com/keys',
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (local)',
    protocol: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    requiresKey: false,
    defaultModel: 'qwen2.5-coder:7b',
    models: ['qwen2.5-coder:7b', 'qwen2.5-coder:14b', 'llama3.2:3b'],
    maxTokensField: 'max_tokens',
    description: 'Local models served by Ollama',
    keyHint: '',
  },
  custom: {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    protocol: 'openai',
    baseUrl: '',
    apiKeyEnv: 'KESTREL_API_KEY',
    requiresKey: false,
    defaultModel: '',
    models: [],
    maxTokensField: 'max_tokens',
    description: 'vLLM, LM Studio, llama.cpp, or any /chat/completions server',
    keyHint: '',
  },
};

export const PROVIDER_ORDER = ['anthropic', 'openai', 'openrouter', 'deepseek', 'groq', 'ollama', 'custom'];

export function getPreset(id) {
  return PROVIDERS[id] || null;
}

export function listProviders() {
  return PROVIDER_ORDER.map((id) => PROVIDERS[id]);
}

export function isProviderId(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}
