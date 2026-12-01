import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  LlmConfigurationError,
  LlmEmptyResponseError,
  LlmError,
  LlmTimeoutError,
  isRetryableKind,
} from '../../../../src/core/llm/llm.errors.js';
import type { LlmProvider } from '../../../../src/core/llm/llm.provider.js';
import type { LlmRequest } from '../../../../src/core/llm/llm.types.js';
import {
  GeminiProvider,
  type GeminiProviderConfig,
} from '../../../../src/core/llm/providers/gemini.provider.js';
import type { GeminiTransport } from '../../../../src/core/llm/providers/gemini.transport.js';

/**
 * The transport is a recording double; the adapter is the real code under test.
 *
 * No socket is opened, `gemini.transport.ts` is never constructed, and no
 * credential is read. Every request the adapter sends is captured so the wire
 * contract can be asserted directly (Section 11.5.1).
 */

interface RecordedCall {
  readonly url: string;
  readonly body: string;
  readonly headers: Record<string, string>;
  readonly signal: AbortSignal;
}

interface RecordingTransport extends GeminiTransport {
  readonly calls: RecordedCall[];
}

function recordingTransport(
  respond: (call: RecordedCall) => { status: number; body: string } = () => ({
    status: 200,
    body: JSON.stringify(completedInteraction('ok')),
  }),
): RecordingTransport {
  const calls: RecordedCall[] = [];
  return {
    calls,
    async send(url, init) {
      const call: RecordedCall = {
        url,
        body: init.body,
        headers: init.headers,
        signal: init.signal,
      };
      calls.push(call);
      return respond(call);
    },
  };
}

function config(overrides: Partial<GeminiProviderConfig> = {}): GeminiProviderConfig {
  return { provider: 'gemini', model: 'default', timeoutMs: 30000, ...overrides };
}

/**
 * A provider whose retry waits are recorded instead of slept.
 *
 * Every case that can produce a 503 must pass one of these: the real delay is five
 * seconds, and a test that waits it would be slower than the run it guards.
 */
function provider(
  transport: GeminiTransport,
  overrides: Partial<GeminiProviderConfig> = {},
  deps: { readonly sleep?: (ms: number) => Promise<void> } = {},
): GeminiProvider {
  return new GeminiProvider(config(overrides), {
    transport,
    sleep: deps.sleep ?? (async () => undefined),
  });
}

/** Records each wait so the retry budget can be asserted, not timed. */
function recordingSleep(): {
  readonly waits: number[];
  readonly sleep: (ms: number) => Promise<void>;
} {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number): Promise<void> => {
      waits.push(ms);
    },
  };
}

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return { prompt: 'hello', maxOutputTokens: 128, ...overrides };
}

function bodyOf(call: RecordedCall): Record<string, unknown> {
  return JSON.parse(call.body) as Record<string, unknown>;
}

/** A generateContent success body with one candidate carrying `text`. */
function completedInteraction(text: string, finishReason = 'STOP'): unknown {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason,
      },
    ],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
  };
}

function ok(body: unknown): { status: number; body: string } {
  return { status: 200, body: JSON.stringify(body) };
}

describe('M4.2 assertion 1 — construction sends no request', () => {
  it('leaves the recording double with zero calls', () => {
    const transport = recordingTransport();
    provider(transport);
    expect(transport.calls).toHaveLength(0);
  });

  it('does not open a socket or resolve a transport of its own', () => {
    const transport = recordingTransport();
    const instance = provider(transport);
    expect(instance).toBeInstanceOf(GeminiProvider);
    expect(transport.calls).toHaveLength(0);
  });
});

describe('M4.2 assertion 2 — complete() issues exactly one request', () => {
  it('sends one request through the injected double', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls).toHaveLength(1);
  });

  it('posts to the model-scoped generateContent endpoint and nowhere else', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
  });

  it('names the alias’s own model in the path', async () => {
    for (const [model, vendorId] of [
      ['default', 'gemini-3.5-flash-lite'],
      ['fast', 'gemini-2.5-flash-lite'],
      ['high-quality', 'gemini-3.8-flash'],
    ] as const) {
      const transport = recordingTransport();
      await provider(transport, { model }).complete(request());
      expect(transport.calls[0]?.url).toBe(
        `https://generativelanguage.googleapis.com/v1beta/models/${vendorId}:generateContent`,
      );
    }
  });

  it('sends a JSON content-type header', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls[0]?.headers).toMatchObject({ 'content-type': 'application/json' });
  });

  it('sends no credential header of its own', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    const headers = transport.calls[0]?.headers ?? {};
    for (const name of Object.keys(headers)) {
      expect(name.toLowerCase()).not.toBe('x-goog-api-key');
      expect(name.toLowerCase()).not.toBe('authorization');
    }
  });

  it('keeps the key out of the URL as well', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls[0]?.url).not.toMatch(/[?&]key=/);
  });
});

describe('M4.2 assertion 3 — the model travels in the path, never in the body', () => {
  it('omits a model field from the body', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(bodyOf(transport.calls[0] as RecordedCall)).not.toHaveProperty('model');
  });

  it('sends only contents and generationConfig for a bare request', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(Object.keys(bodyOf(transport.calls[0] as RecordedCall)).sort()).toEqual([
      'contents',
      'generationConfig',
    ]);
  });

  it('sends no Interactions-era fields', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    const body = bodyOf(transport.calls[0] as RecordedCall);
    for (const legacy of ['input', 'store', 'generation_config', 'steps']) {
      expect(body).not.toHaveProperty(legacy);
    }
  });
});

describe('M4.2 assertion 4 — temperature is never transmitted', () => {
  it('omits the temperature key even when the request supplies one', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ temperature: 0.7 }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(body).not.toHaveProperty('temperature');
    expect(body['generationConfig']).not.toHaveProperty('temperature');
  });

  it('sends no sampling parameter at all', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ temperature: 0.2 }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(Object.keys(body['generationConfig'] as object)).toEqual(['maxOutputTokens']);
  });
});

describe('M4.2 assertion 5 — maxOutputTokens is copied unmodified', () => {
  it('places the request value on generationConfig.maxOutputTokens', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ maxOutputTokens: 1234 }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(body['generationConfig']).toEqual({ maxOutputTokens: 1234 });
  });

  it('never clamps a large value', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ maxOutputTokens: 32768 }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect((body['generationConfig'] as Record<string, unknown>)['maxOutputTokens']).toBe(32768);
  });

  it('never raises a small value', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ maxOutputTokens: 1 }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect((body['generationConfig'] as Record<string, unknown>)['maxOutputTokens']).toBe(1);
  });
});

describe('M4.2 assertion 6 — model alias mapping', () => {
  it('maps default to the current vendor id', async () => {
    const transport = recordingTransport();
    await provider(transport, { model: 'default' }).complete(request());
    expect(transport.calls[0]?.url).toContain('/models/gemini-3.5-flash-lite:');
  });

  it('maps fast to the current vendor id', async () => {
    const transport = recordingTransport();
    await provider(transport, { model: 'fast' }).complete(request());
    expect(transport.calls[0]?.url).toContain('/models/gemini-2.5-flash-lite:');
  });

  it('maps high-quality to the current vendor id', async () => {
    const transport = recordingTransport();
    await provider(transport, { model: 'high-quality' }).complete(request());
    expect(transport.calls[0]?.url).toContain('/models/gemini-3.8-flash:');
  });

  it('never transmits the logical alias itself', async () => {
    const transport = recordingTransport();
    await provider(transport, { model: 'fast' }).complete(request());
    expect(transport.calls[0]?.url).not.toContain('models/fast');
    expect(transport.calls[0]?.body).not.toContain('"fast"');
  });

  it('reports the logical name, not the vendor id, on the response', async () => {
    const transport = recordingTransport();
    const response = await provider(transport, { model: 'high-quality' }).complete(request());
    expect(response.model).toBe('high-quality');
  });

  it('exposes the mapped vendor id on its model ref', () => {
    const instance = provider(recordingTransport(), { model: 'fast' });
    expect(instance.model).toEqual({ name: 'fast', vendorModelId: 'gemini-2.5-flash-lite' });
  });
});

describe('M4.2 assertion 7 — three-valued truncation from finishReason', () => {
  it('maps STOP to false', async () => {
    const transport = recordingTransport(() => ok(completedInteraction('done', 'STOP')));
    const response = await provider(transport).complete(request());
    expect(response.truncated).toBe(false);
  });

  it('maps MAX_TOKENS to true', async () => {
    const transport = recordingTransport(() => ok(completedInteraction('partial', 'MAX_TOKENS')));
    const response = await provider(transport).complete(request());
    expect(response.truncated).toBe(true);
  });

  it('maps an absent finishReason to null', async () => {
    const transport = recordingTransport(() =>
      ok({ candidates: [{ content: { parts: [{ text: 'x' }] } }] }),
    );
    const response = await provider(transport).complete(request());
    expect(response.truncated).toBeNull();
  });

  it('maps a safety stop to null, never false', async () => {
    const transport = recordingTransport(() => ok(completedInteraction('x', 'SAFETY')));
    const response = await provider(transport).complete(request());
    expect(response.truncated).toBeNull();
  });

  it('treats a blocked prompt as an error rather than a response', async () => {
    const transport = recordingTransport(() =>
      ok({
        promptFeedback: {
          blockReason: 'SAFETY',
          safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }],
        },
      }),
    );
    await expect(provider(transport).complete(request())).rejects.toBeInstanceOf(LlmError);
  });

  it('names the block reason and never the vendor message', async () => {
    const transport = recordingTransport(() =>
      ok({
        promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
        error: { message: 'blocked: this message quotes request text' },
      }),
    );

    const error: unknown = await provider(transport)
      .complete(request())
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).message).toBe('Gemini blocked the prompt (PROHIBITED_CONTENT)');
    expect((error as LlmError).message).not.toContain('request text');
    expect((error as LlmError).kind).toBe('invalid_request');
  });
});

describe('M4.2 assertion 8 — non-2xx maps by documented error.status', () => {
  const cases: readonly {
    readonly status: number;
    readonly code: string;
    readonly kind: string;
  }[] = [
    { status: 401, code: 'UNAUTHENTICATED', kind: 'authentication' },
    { status: 403, code: 'PERMISSION_DENIED', kind: 'authentication' },
    { status: 400, code: 'INVALID_ARGUMENT', kind: 'invalid_request' },
    { status: 400, code: 'FAILED_PRECONDITION', kind: 'invalid_request' },
    { status: 404, code: 'NOT_FOUND', kind: 'invalid_request' },
    { status: 429, code: 'RESOURCE_EXHAUSTED', kind: 'rate_limit' },
    { status: 500, code: 'INTERNAL', kind: 'unavailable' },
    { status: 503, code: 'UNAVAILABLE', kind: 'unavailable' },
    { status: 504, code: 'DEADLINE_EXCEEDED', kind: 'timeout' },
    { status: 499, code: 'CANCELLED', kind: 'timeout' },
    { status: 500, code: 'DATA_LOSS', kind: 'invalid_response' },
  ];

  for (const { status, code, kind } of cases) {
    it(`maps ${code} (HTTP ${status}) to ${kind}`, async () => {
      const transport = recordingTransport(() => ({
        status,
        // Real bodies carry the numeric HTTP status in `code` and the string
        // enum in `status`; the message can quote request content.
        body: JSON.stringify({ error: { code: status, status: code, message: 'vendor text' } }),
      }));
      const error = await provider(transport)
        .complete(request())
        .then(() => undefined)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(LlmError);
      expect((error as LlmError).kind).toBe(kind);
      expect((error as LlmError).statusCode).toBe(status);
      // Retryability is derived from the kind by the single authoritative table,
      // so it must agree with that table rather than with a per-code column.
      expect((error as LlmError).retryable).toBe(isRetryableKind((error as LlmError).kind));
    });
  }

  it('falls back to the HTTP status when the status is unlisted', async () => {
    const transport = recordingTransport(() => ({
      status: 429,
      body: JSON.stringify({ error: { code: 429, status: 'SOME_NEW_CODE', message: 'x' } }),
    }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'rate_limit',
    });
  });

  it('falls back to the HTTP status when the body is not JSON', async () => {
    const transport = recordingTransport(() => ({ status: 500, body: 'gateway blew up' }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });

  it('maps a 400 with an unparseable body to invalid_request', async () => {
    const transport = recordingTransport(() => ({ status: 400, body: '<html>' }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'invalid_request',
    });
  });

  it('maps a 404 for an unknown model to a non-retryable invalid_request', async () => {
    const transport = recordingTransport(() => ({
      status: 404,
      body: JSON.stringify({
        error: {
          code: 404,
          status: 'NOT_FOUND',
          message: 'models/gemini-9-omega is not found',
        },
      }),
    }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'invalid_request',
      retryable: false,
    });
  });

  it('names the documented status without forwarding the vendor message', async () => {
    const transport = recordingTransport(() => ({
      status: 400,
      body: JSON.stringify({
        error: { code: 400, status: 'INVALID_ARGUMENT', message: 'prompt text echoed back here' },
      }),
    }));
    const error = await provider(transport)
      .complete(request())
      .then(() => undefined)
      .catch((caught: unknown) => caught as LlmError);

    expect(error?.message).toContain('INVALID_ARGUMENT');
    expect(error?.message).not.toContain('prompt text echoed back here');
  });
});

describe('M4.2 assertion 9 — an unknown alias fails at construction', () => {
  it('throws LlmConfigurationError for an unknown logical name', () => {
    expect(() => provider(recordingTransport(), { model: 'gpt-4' })).toThrow(LlmConfigurationError);
  });

  it('names the offending value and the accepted aliases', () => {
    expect(() => provider(recordingTransport(), { model: 'turbo' })).toThrow(/turbo/);
  });

  it('fails before the transport is ever called', () => {
    const transport = recordingTransport();
    expect(() => provider(transport, { model: 'nope' })).toThrow(LlmConfigurationError);
    expect(transport.calls).toHaveLength(0);
  });

  it('classifies the failure as non-retryable configuration', () => {
    try {
      provider(recordingTransport(), { model: 'nope' });
      expect.unreachable('construction should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(LlmConfigurationError);
      expect((error as LlmConfigurationError).kind).toBe('configuration');
      expect((error as LlmConfigurationError).retryable).toBe(false);
    }
  });
});

describe('M4.2 assertion 10 — text is read from the first candidate', () => {
  it('joins multiple text parts of the first candidate', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [
          {
            content: {
              parts: [{ text: 'Hello ' }, { text: 'world' }],
            },
            finishReason: 'STOP',
          },
        ],
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.text).toBe('Hello world');
  });

  it('ignores thinking parts that carry text', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [
          {
            content: {
              parts: [{ text: 'SECRET REASONING', thought: true }, { text: 'visible answer' }],
            },
            finishReason: 'STOP',
          },
        ],
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.text).toBe('visible answer');
    expect(response.text).not.toContain('SECRET REASONING');
  });

  it('ignores non-text parts without stringifying them', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }, { text: 'caption' }],
            },
            finishReason: 'STOP',
          },
        ],
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.text).toBe('caption');
  });

  it('reads only the first candidate', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [
          { content: { parts: [{ text: 'first' }] }, finishReason: 'STOP' },
          { content: { parts: [{ text: 'second' }] }, finishReason: 'STOP' },
        ],
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.text).toBe('first');
  });
});

describe('M4.2 assertion 11 — empty output is an error', () => {
  it('throws LlmEmptyResponseError when the candidate carries no parts', async () => {
    const transport = recordingTransport(() => ok({ candidates: [{ content: { parts: [] } }] }));
    await expect(provider(transport).complete(request())).rejects.toBeInstanceOf(
      LlmEmptyResponseError,
    );
  });

  it('throws LlmEmptyResponseError when there are no candidates', async () => {
    const transport = recordingTransport(() => ok({ candidates: [] }));
    await expect(provider(transport).complete(request())).rejects.toBeInstanceOf(
      LlmEmptyResponseError,
    );
  });

  it('treats whitespace-only output as empty', async () => {
    const transport = recordingTransport(() => ok(completedInteraction('   ')));
    await expect(provider(transport).complete(request())).rejects.toBeInstanceOf(
      LlmEmptyResponseError,
    );
  });

  it('never resolves with empty text', async () => {
    const transport = recordingTransport(() => ok(completedInteraction('')));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'empty_response',
    });
  });

  it('treats a missing candidates array as invalid_response', async () => {
    const transport = recordingTransport(() => ok({ usageMetadata: {} }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('treats a non-JSON body as invalid_response', async () => {
    const transport = recordingTransport(() => ({ status: 200, body: '<html>ok</html>' }));
    await expect(provider(transport).complete(request())).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});

describe('M4.2 assertion 12 — absent usage yields null, never zero', () => {
  it('reports null counts when usageMetadata is absent', async () => {
    const transport = recordingTransport(() =>
      ok({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }),
    );
    const response = await provider(transport).complete(request());
    expect(response.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null });
  });

  it('reports null for individual absent usage fields', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5 },
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.usage).toEqual({ inputTokens: 5, outputTokens: null, totalTokens: null });
  });

  it('maps reported usage fields', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 22, totalTokenCount: 33 },
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.usage).toEqual({ inputTokens: 11, outputTokens: 22, totalTokens: 33 });
  });

  it('never substitutes zero for an absent count', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }],
        usageMetadata: {},
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.usage.inputTokens).not.toBe(0);
    expect(response.usage.inputTokens).toBeNull();
  });

  it('ignores the retired total_* field names', async () => {
    const transport = recordingTransport(() =>
      ok({
        candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }],
        usage: { total_input_tokens: 11, total_output_tokens: 22, total_tokens: 33 },
      }),
    );
    const response = await provider(transport).complete(request());
    expect(response.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null });
  });
});

describe('M4.2 — request prompt mapping and system instruction', () => {
  it('sends the prompt verbatim inside contents[0].parts[0].text', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ prompt: 'translate this: héllo' }));
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(body['contents']).toEqual([
      { role: 'user', parts: [{ text: 'translate this: héllo' }] },
    ]);
  });

  it('omits systemInstruction when undefined', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(bodyOf(transport.calls[0] as RecordedCall)).not.toHaveProperty('systemInstruction');
  });

  it('sends systemInstruction as a parts array when defined', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request({ systemInstruction: 'be terse' }));
    expect(bodyOf(transport.calls[0] as RecordedCall)['systemInstruction']).toEqual({
      parts: [{ text: 'be terse' }],
    });
  });

  it('keeps the prompt and the system instruction separate', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(
      request({ prompt: 'the article', systemInstruction: 'translate to zh-TW' }),
    );
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(body['contents']).toEqual([{ role: 'user', parts: [{ text: 'the article' }] }]);
    expect(body['systemInstruction']).toEqual({ parts: [{ text: 'translate to zh-TW' }] });
  });

  it('sends no stream or background flag', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    const body = bodyOf(transport.calls[0] as RecordedCall);
    expect(body).not.toHaveProperty('stream');
    expect(body).not.toHaveProperty('background');
  });
});

describe('M4.2 — no API key reaches the adapter', () => {
  it('accepts a config object with no apiKey field at the type level', () => {
    // `GeminiProviderConfig` omits `apiKey`; this literal has no key and compiles.
    const cfg: GeminiProviderConfig = { provider: 'gemini', model: 'default', timeoutMs: 1000 };
    expect(cfg).not.toHaveProperty('apiKey');
  });

  it('never sends a credential in the body', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls[0]?.body).not.toMatch(/api[_-]?key/i);
  });

  it('keeps the key out of the module source and out of process.env', () => {
    const source = readFileSync(
      new URL('../../../../src/core/llm/providers/gemini.provider.ts', import.meta.url),
      'utf8',
    );
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

    // The word `apiKey` appears exactly once, in the `Omit<..., 'apiKey'>`
    // exclusion that *removes* it from the adapter's config type. That is the
    // enforcement, not a violation (Section 11.1.4).
    expect(code).toMatch(/Omit<LlmProviderConfig, 'apiKey'>/);

    // What must never appear is any way to *obtain* the key.
    expect(code).not.toMatch(/\.apiKey\b/);
    expect(code).not.toMatch(/process\.env/);
    expect(code).not.toMatch(/GEMINI_API_KEY/);
  });
});

describe('M4.2 — no second network egress path', () => {
  const source = readFileSync(
    new URL('../../../../src/core/llm/providers/gemini.provider.ts', import.meta.url),
    'utf8',
  );

  it('imports no networking module', () => {
    const specifiers = [...source.matchAll(/^import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map(
      (match) => match[1] ?? '',
    );
    for (const forbidden of [
      'node:http',
      'node:https',
      'node:http2',
      'node:net',
      'node:tls',
      'node:dns',
      'undici',
    ]) {
      expect(specifiers).not.toContain(forbidden);
    }
  });

  it('references no global fetch or HTTP client', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/httpsRequest|httpRequest|createConnection/);
  });

  it('does not construct a transport of its own', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/createGeminiTransport/);
  });

  it('imports the transport module for its type only', () => {
    // Section 9.5.3.1 closes the adapter over itself and `llm.errors`: the URL
    // is built inside the adapter rather than taken from the boundary module.
    const valueImports = [
      ...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ].map((match) => match[1] ?? '');
    expect(valueImports).not.toContain('./gemini.transport.js');
  });

  it('builds a URL on the same origin the transport enforces', async () => {
    const { GEMINI_ORIGIN } =
      await import('../../../../src/core/llm/providers/gemini.transport.js');
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(new URL(transport.calls[0]?.url ?? '').origin).toBe(GEMINI_ORIGIN);
  });

  it('reaches the network only through the injected transport', async () => {
    const transport = recordingTransport();
    const instance = provider(transport);
    await instance.complete(request());
    expect(transport.calls).toHaveLength(1);
  });
});

describe('M4.2 — timeout and abort composition', () => {
  it('passes an AbortSignal to the transport', async () => {
    const transport = recordingTransport();
    await provider(transport).complete(request());
    expect(transport.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('honours a per-call timeout override', async () => {
    const transport = recordingTransport();
    await provider(transport, { timeoutMs: 60000 }).complete(request({ timeoutMs: 5 }));
    const signal = transport.calls[0]?.signal;
    // A 5 ms deadline fires almost immediately; a 60 s one does not.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(signal?.aborted).toBe(true);
  });

  it('propagates a caller abort to the signal the transport sees', async () => {
    const controller = new AbortController();
    const transport = recordingTransport();
    const pending = provider(transport).complete(request({ signal: controller.signal }));
    controller.abort();
    await pending.catch(() => undefined);
    expect(transport.calls[0]?.signal.aborted).toBe(true);
  });

  it('rejects with LlmTimeoutError when the transport reports a timeout', async () => {
    const transport: GeminiTransport = {
      send: () => Promise.reject(new LlmTimeoutError('Gemini request timed out')),
    };
    await expect(provider(transport).complete(request())).rejects.toBeInstanceOf(LlmTimeoutError);
  });
});

describe('M4.2 — provider identity', () => {
  it('is assignable to LlmProvider', () => {
    const instance: LlmProvider = provider(recordingTransport());
    expect(instance.id).toBe('gemini');
  });

  it('reports a positive durationMs', async () => {
    const transport = recordingTransport();
    const response = await provider(transport).complete(request());
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('M4.2 — a 503 is retried, then the fallback model is tried', () => {
  const unavailable = (): { status: number; body: string } => ({
    status: 503,
    body: JSON.stringify({
      error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded.' },
    }),
  });

  /** Answers with the given sequence, repeating the last entry once it runs out. */
  function scripted(responses: readonly { status: number; body: string }[]): RecordingTransport {
    let index = 0;
    return recordingTransport(() => {
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return response ?? ok(completedInteraction('ok'));
    });
  }

  it('waits five seconds and retries, up to two re-sends, then succeeds', async () => {
    const transport = scripted([unavailable(), unavailable(), ok(completedInteraction('done'))]);
    const sleep = recordingSleep();

    const response = await provider(transport, {}, { sleep: sleep.sleep }).complete(request());

    expect(response.text).toBe('done');
    expect(response.model).toBe('default');
    expect(transport.calls).toHaveLength(3);
    expect(sleep.waits).toEqual([5000, 5000]);
    expect(transport.calls.map((call) => call.url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    ]);
  });

  it('switches to the fallback model once the retries are spent', async () => {
    const transport = scripted([
      unavailable(),
      unavailable(),
      unavailable(),
      ok(completedInteraction('from the fallback')),
    ]);
    const sleep = recordingSleep();

    const response = await provider(transport, {}, { sleep: sleep.sleep }).complete(request());

    expect(response.text).toBe('from the fallback');
    // The answer names the model that produced it, not the configured alias.
    expect(response.model).toBe('fast');
    expect(transport.calls).toHaveLength(4);
    expect(transport.calls[3]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
    );
    // Three attempts on the primary means two waits; the fallback adds none.
    expect(sleep.waits).toEqual([5000, 5000]);
  });

  it('falls back to the default model when the fast model is the primary', async () => {
    const transport = scripted([
      unavailable(),
      unavailable(),
      unavailable(),
      ok(completedInteraction('from the default')),
    ]);
    const sleep = recordingSleep();

    const response = await provider(transport, { model: 'fast' }, { sleep: sleep.sleep }).complete(
      request(),
    );

    expect(response.model).toBe('default');
    expect(transport.calls[3]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
  });

  it('rejects with the fallback failure when both models stay unavailable', async () => {
    const transport = scripted([unavailable()]);
    const sleep = recordingSleep();

    const error = await provider(transport, {}, { sleep: sleep.sleep })
      .complete(request())
      .then(() => undefined)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).kind).toBe('unavailable');
    expect((error as LlmError).statusCode).toBe(503);
    expect(transport.calls).toHaveLength(4);
    expect(sleep.waits).toEqual([5000, 5000]);
  });

  it('retries a dropped connection, which the transport also reports as unavailable', async () => {
    let attempts = 0;
    const transport: GeminiTransport = {
      async send() {
        attempts += 1;
        if (attempts === 1) {
          throw new LlmError('unavailable', 'Gemini request failed', { providerId: 'gemini' });
        }
        return ok(completedInteraction('after the reset'));
      },
    };
    const sleep = recordingSleep();

    const response = await provider(transport, {}, { sleep: sleep.sleep }).complete(request());

    expect(response.text).toBe('after the reset');
    expect(attempts).toBe(2);
    expect(sleep.waits).toEqual([5000]);
  });

  it('does not wait when the first attempt succeeds', async () => {
    const transport = recordingTransport();
    const sleep = recordingSleep();

    await provider(transport, {}, { sleep: sleep.sleep }).complete(request());

    expect(sleep.waits).toEqual([]);
    expect(transport.calls).toHaveLength(1);
  });
});

describe('M4.2 — failures that must never be retried', () => {
  it('sends a 429 exactly once: the quota is gone, so a retry only wastes the run', async () => {
    const transport = recordingTransport(() => ({
      status: 429,
      body: JSON.stringify({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' },
      }),
    }));
    const sleep = recordingSleep();

    await expect(
      provider(transport, {}, { sleep: sleep.sleep }).complete(request()),
    ).rejects.toMatchObject({ kind: 'rate_limit' });

    expect(transport.calls).toHaveLength(1);
    expect(sleep.waits).toEqual([]);
  });

  it('sends a rejected request exactly once', async () => {
    const transport = recordingTransport(() => ({
      status: 400,
      body: JSON.stringify({
        error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Bad request.' },
      }),
    }));
    const sleep = recordingSleep();

    await expect(
      provider(transport, {}, { sleep: sleep.sleep }).complete(request()),
    ).rejects.toMatchObject({ kind: 'invalid_request' });

    expect(transport.calls).toHaveLength(1);
    expect(sleep.waits).toEqual([]);
  });

  it('does not re-send after its own deadline expires', async () => {
    const transport: GeminiTransport = {
      async send() {
        throw new LlmTimeoutError('Gemini request timed out', { providerId: 'gemini' });
      },
    };
    const sleep = recordingSleep();

    await expect(
      provider(transport, {}, { sleep: sleep.sleep }).complete(request()),
    ).rejects.toBeInstanceOf(LlmTimeoutError);

    expect(sleep.waits).toEqual([]);
  });
});
