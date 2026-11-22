import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export type AiProviderId = 'gemini' | 'openai_compatible' | 'mock';

export interface AiChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiGenerateRequest {
  systemInstruction: string;
  history: AiChatTurn[];
  userMessage: string;
}

export interface AiGenerateResult {
  text: string;
  provider: AiProviderId;
  model: string;
}

export interface AiProviderAdapter {
  readonly id: AiProviderId;
  readonly model: string;
  isConfigured(): boolean;
  generateReply(request: AiGenerateRequest): Promise<AiGenerateResult>;
}

export class AiProviderNotConfiguredError extends Error {
  readonly code = 'AI_PROVIDER_NOT_CONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'AiProviderNotConfiguredError';
  }
}

export class AiProviderRequestError extends Error {
  readonly code = 'AI_PROVIDER_UNAVAILABLE';
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AiProviderRequestError';
    this.status = status;
  }
}

export interface AiGatewayConfig {
  provider: AiProviderId;
  model: string;
  apiKey: string;
  baseUrl?: string;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_OPENAI_COMPAT_MODEL = 'gpt-4o-mini';

export function resolveAiGatewayConfig(env: Record<string, unknown> = {}): AiGatewayConfig {
  const rawProvider = String(env.AI_PROVIDER || 'gemini').trim().toLowerCase();
  const provider: AiProviderId =
    rawProvider === 'openai_compatible'
      ? 'openai_compatible'
      : rawProvider === 'mock'
        ? 'mock'
        : 'gemini';

  const rawKey =
    provider === 'gemini'
      ? String(env.GEMINI_API_KEY || env.AI_API_KEY || '').trim()
      : String(env.AI_API_KEY || env.OPENAI_API_KEY || '').trim();

  const defaultModel =
    provider === 'openai_compatible' ? DEFAULT_OPENAI_COMPAT_MODEL : DEFAULT_GEMINI_MODEL;

  const model = String(env.AI_MODEL || defaultModel).trim() || defaultModel;
  const baseUrl = String(env.AI_BASE_URL || 'https://api.openai.com/v1')
    .trim()
    .replace(/\/+$/, '');

  return {
    provider,
    model,
    apiKey: rawKey,
    baseUrl,
  };
}

/**
 * Default adapter using official @google/genai SDK (supports Gemini 4 Hydrogen/Lite server-side).
 */
export class GeminiProviderAdapter implements AiProviderAdapter {
  readonly id: AiProviderId = 'gemini';
  readonly model: string;
  private readonly apiKey: string;

  constructor(options: { apiKey: string; model?: string }) {
    this.apiKey = options.apiKey.trim();
    this.model = options.model?.trim() || DEFAULT_GEMINI_MODEL;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey) && !this.apiKey.startsWith('replace-with-');
  }

  async generateReply(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (!this.isConfigured()) {
      throw new AiProviderNotConfiguredError(
        'GEMINI_API_KEY is not configured on the server yet. Configure GEMINI_API_KEY via Worker Secrets (wrangler secret put GEMINI_API_KEY) to enable live TRADE CONNECT AI responses.'
      );
    }

    const ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const contents = [
      ...request.history.map((turn) => ({
        role: turn.role === 'assistant' ? ('model' as const) : ('user' as const),
        parts: [{ text: turn.content }],
      })),
      {
        role: 'user' as const,
        parts: [{ text: request.userMessage }],
      },
    ];

    try {
      const response = await ai.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction: request.systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const text = (response.text || '').trim();
      if (!text) {
        throw new AiProviderRequestError('AI model returned an empty response.', 502);
      }
      return {
        text,
        provider: this.id,
        model: this.model,
      };
    } catch (err) {
      if (err instanceof AiProviderRequestError || err instanceof AiProviderNotConfiguredError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Gemini request failed.';
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : 502;
      throw new AiProviderRequestError(message, status);
    }
  }
}

/**
 * Provider-independent OpenAI-compatible HTTP adapter (works on Workers fetch with zero extra SDKs:
 * OpenAI, Cloudflare Workers AI OpenAI endpoint, Groq, OpenRouter, or self-hosted endpoints).
 */
export class OpenAiCompatibleProviderAdapter implements AiProviderAdapter {
  readonly id: AiProviderId = 'openai_compatible';
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: { apiKey: string; baseUrl?: string; model?: string }) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = options.model?.trim() || DEFAULT_OPENAI_COMPAT_MODEL;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey) && Boolean(this.baseUrl) && !this.apiKey.startsWith('replace-with-');
  }

  async generateReply(request: AiGenerateRequest): Promise<AiGenerateResult> {
    if (!this.isConfigured()) {
      throw new AiProviderNotConfiguredError(
        'AI_API_KEY is not configured for OpenAI-compatible provider mode.'
      );
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: request.systemInstruction },
          ...request.history.map((turn) => ({
            role: turn.role,
            content: turn.content,
          })),
          { role: 'user', content: request.userMessage },
        ],
      }),
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new AiProviderRequestError(
        `Upstream AI provider returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
        res.status
      );
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content?.trim() || '';
    if (!text) {
      throw new AiProviderRequestError('Upstream AI provider returned empty content.', 502);
    }
    return {
      text,
      provider: this.id,
      model: this.model,
    };
  }
}

export function createAiProviderAdapter(config: AiGatewayConfig): AiProviderAdapter {
  if (config.provider === 'openai_compatible') {
    return new OpenAiCompatibleProviderAdapter({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
    });
  }
  return new GeminiProviderAdapter({
    apiKey: config.apiKey,
    model: config.model,
  });
}
