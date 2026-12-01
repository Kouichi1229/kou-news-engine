import {
  LlmConfigurationError,
  LlmEmptyResponseError,
  LlmError,
  type LlmErrorKind,
} from '../llm.errors.js';
import type { LlmProvider } from '../llm.provider.js';
import type { LlmModelRef, LlmRequest, LlmResponse, LlmUsage } from '../llm.types.js';
import type { LlmProviderConfig } from '../provider.factory.js';
import type { GeminiTransport } from './gemini.transport.js';

/**
 * The Gemini adapter for the `generateContent` REST API.
 *
 * Vendor-free above this file: it implements `LlmProvider` and speaks only
 * `LlmRequest` / `LlmResponse` / `LlmError` to its callers. It opens no socket —
 * every request goes through the injected `GeminiTransport` (Section 9.5).
 *
 * The API key is deliberately outside this module's reach: the config type below
 * omits it, so the compiler prevents the adapter from ever holding a credential
 * (Section 11.1.4). The key lives only inside the transport's send boundary.
 */

/**
 * The API origin, repeated from the transport module on purpose.
 *
 * Section 9.5.3.1 closes the adapter over itself and `llm.errors` alone: a
 * value-level import of the transport boundary is a finding. The transport
 * re-asserts this origin before any socket exists, so a drift between the two
 * literals fails closed instead of reaching a foreign host.
 */
const GEMINI_API_ORIGIN = 'https://generativelanguage.googleapis.com';

/**
 * The generateContent URL for one vendor model id.
 *
 * The model is a path segment, not a body field, so it is encoded rather than
 * interpolated: a configured id must not be able to add a path segment or a
 * query parameter.
 */
function generateContentUrl(vendorModelId: string): string {
  return `${GEMINI_API_ORIGIN}/v1beta/models/${encodeURIComponent(vendorModelId)}:generateContent`;
}

/** Adapter configuration: provider-wide settings, with the credential excluded. */
export type GeminiProviderConfig = Omit<LlmProviderConfig, 'apiKey'>;

/** The one dependency this adapter has, and it is required (Section 9.5.4). */
export interface GeminiProviderDeps {
  readonly transport: GeminiTransport;
  /**
   * Waits between transient-failure attempts. Defaults to `setTimeout`.
   *
   * Injected so tests exercise the retry budget without spending it in real time,
   * and so the adapter keeps no scheduler of its own.
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * How long to wait before re-sending after a transient failure.
 *
 * Five seconds is enough for a 503 spike to clear at the vendor and short enough
 * that a derivation of a handful of articles still fits inside the run.
 */
export const TRANSIENT_RETRY_DELAY_MS = 5000;

/** Re-sends after the first attempt. Three attempts in total, then the fallback. */
export const TRANSIENT_MAX_RETRIES = 2;

/**
 * Ratified logical-name → vendor-id table (O-1, Section 11.1.1).
 *
 * Private on purpose: not exported, not configurable, not in the factory. Aliases
 * are application vocabulary and never reach the vendor; only the mapped id does.
 *
 * Do not substitute the 2.5 generation: `gemini-2.5-flash` and `gemini-2.5-pro`
 * are deprecated, restricted to accounts that used them before the deprecation,
 * and answer HTTP 404 `NOT_FOUND` for every other key. These three ids are the
 * documented current models and the documented successors of the 2.5 line.
 */
const MODEL_IDS: Readonly<Record<string, string>> = {
  default: 'gemini-3.5-flash-lite',
  fast: 'gemini-2.5-flash-lite',
  'high-quality': 'gemini-3.8-flash',
};

/**
 * Vendor `error.code` → `LlmError` kind (Section 11.6.6).
 *
 * A documented lookup rather than status-code guessing. Codes outside this table
 * fall back to the HTTP status, which is the vendor's own documented fallback.
 */
const KIND_BY_VENDOR_CODE: Readonly<Record<string, LlmErrorKind>> = {
  // Real generateContent failures carry an UPPER_SNAKE `error.status`
  // (RESOURCE_EXHAUSTED, NOT_FOUND, ...); the keys are matched lower-cased.
  resource_exhausted: 'rate_limit',
  unauthenticated: 'authentication',
  data_loss: 'invalid_response',
  internal: 'unavailable',
  unknown: 'unavailable',
  authentication: 'authentication',
  permission_denied: 'authentication',
  invalid_request: 'invalid_request',
  failed_precondition: 'invalid_request',
  parameter_unknown: 'invalid_request',
  out_of_range: 'invalid_request',
  not_found: 'invalid_request',
  model_not_found: 'invalid_request',
  already_exists: 'invalid_request',
  aborted: 'timeout',
  rate_limit_exceeded: 'rate_limit',
  quota_exceeded: 'rate_limit',
  too_many_requests: 'rate_limit',
  cancelled: 'timeout',
  api_error: 'unavailable',
  unimplemented: 'invalid_request',
  service_unavailable: 'unavailable',
  deadline_exceeded: 'timeout',
  safety: 'invalid_response',
  recitation: 'invalid_response',
  language: 'invalid_response',
  prohibited_content: 'invalid_response',
  spii: 'invalid_response',
  blocklist: 'invalid_response',
  malformed_function_call: 'invalid_response',
  unexpected_tool_call: 'invalid_response',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A count, or `null` when the vendor did not report it. Never estimated. */
function tokenOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function kindFromStatus(status: number): LlmErrorKind {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'unavailable';
  return 'invalid_request';
}

/**
 * Reads the documented failure status from an error body, if present.
 *
 * `generateContent` reports it as `error.status` (a string such as
 * `RESOURCE_EXHAUSTED`) while `error.code` is the HTTP status as a number. The
 * string is preferred; a string `code` is accepted for older bodies.
 */
function extractErrorCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed) || !isRecord(parsed['error'])) return undefined;
    const error = parsed['error'];
    const status = error['status'];
    if (typeof status === 'string' && status !== '') return status;
    const code = error['code'];
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Maps a non-2xx response to an `LlmError`.
 *
 * Only the documented `code` and the status are surfaced. The vendor `message` and
 * the raw body are never forwarded, because Google's messages can quote request
 * content (Section 11.6.6).
 */
function classifyHttpFailure(status: number, body: string): LlmError {
  const code = extractErrorCode(body);
  const kind =
    (code === undefined ? undefined : KIND_BY_VENDOR_CODE[code.toLowerCase()]) ??
    kindFromStatus(status);
  const detail = code === undefined ? '' : ` (${code})`;
  return new LlmError(kind, `Gemini request failed with HTTP ${status}${detail}`, {
    providerId: 'gemini',
    statusCode: status,
  });
}

/**
 * Builds the generateContent request body.
 *
 * The model is a path segment of the URL, never a body field. `temperature` is
 * dropped by policy and never transmitted (Section 11.1.2). The system
 * instruction is omitted rather than sent as `undefined`.
 */
function buildRequestBody(request: LlmRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
    generationConfig: { maxOutputTokens: request.maxOutputTokens },
  };
  if (request.systemInstruction !== undefined) {
    body['systemInstruction'] = { parts: [{ text: request.systemInstruction }] };
  }
  return body;
}

/** Composes the per-call deadline with the caller's signal (Section 9.5, 11.6.7). */
function buildSignal(request: LlmRequest, config: GeminiProviderConfig): AbortSignal {
  const timeoutMs = request.timeoutMs ?? config.timeoutMs;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return request.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([request.signal, timeoutSignal]);
}

/**
 * Joins the text parts of the first candidate.
 *
 * The documented reply is `candidates[0].content.parts[].text`. Parts without a
 * string `text` (for example a `thought` part or an inline-data part) are skipped
 * rather than stringified.
 */
function extractCandidateText(candidates: readonly unknown[]): string {
  const first = candidates[0];
  if (!isRecord(first)) return '';
  const content = first['content'];
  if (!isRecord(content)) return '';
  const parts = content['parts'];
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const part of parts) {
    if (!isRecord(part) || typeof part['text'] !== 'string') continue;
    // A thinking model marks reasoning parts with `thought: true`; those are
    // never part of the answer.
    if (part['thought'] === true) continue;
    text += part['text'];
  }
  return text;
}

/**
 * Three-valued truncation from `finishReason`.
 *
 * `MAX_TOKENS` is the only documented truncation signal; anything else that is
 * not a clean `STOP` — a safety stop, an absent field — yields `null`, never
 * `false`. An unknown must not be read as a complete translation.
 */
function truncatedFromFinishReason(reason: unknown): boolean | null {
  if (reason === 'STOP') return false;
  if (reason === 'MAX_TOKENS') return true;
  return null;
}

/**
 * Whether a failure is worth another attempt.
 *
 * `unavailable` is the kind for HTTP 5xx and for a connection that dropped, which
 * is exactly the transient class. `rate_limit` is deliberately excluded: a 429 is
 * the vendor saying the quota is spent, and retrying it only wastes the run.
 */
function isTransient(error: unknown): boolean {
  return error instanceof LlmError && error.kind === 'unavailable';
}

/**
 * The sibling model to try when the configured one stays unavailable.
 *
 * The `fast` alias is the cheap fallback for the two larger models, and `default`
 * is the fallback when the cheap one is the primary — always a different model, so
 * the retry is not a repeat of the same saturated capacity.
 */
function fallbackModelRef(primary: LlmModelRef): LlmModelRef {
  const name = primary.name === 'fast' ? 'default' : 'fast';
  const vendorModelId = MODEL_IDS[name];
  if (vendorModelId === undefined) {
    return primary;
  }
  return { name, vendorModelId };
}

export class GeminiProvider implements LlmProvider {
  readonly id = 'gemini';
  readonly model: LlmModelRef;

  private readonly config: GeminiProviderConfig;
  private readonly transport: GeminiTransport;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: GeminiProviderConfig, deps: GeminiProviderDeps) {
    // An unknown alias fails here, before any socket could open (Section 11.1.1).
    const vendorModelId = MODEL_IDS[config.model];
    if (vendorModelId === undefined) {
      throw new LlmConfigurationError(
        `Unknown logical model '${config.model}'; expected one of: ${Object.keys(MODEL_IDS).join(', ')}`,
        { providerId: 'gemini' },
      );
    }

    this.config = config;
    this.transport = deps.transport;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.model = { name: config.model, vendorModelId };
  }

  /**
   * One answer, with a bounded retry for transient failures and one fallback model.
   *
   * A 503 (`unavailable`) or a dropped connection is retried twice, five seconds
   * apart, on the same model; if it still fails, the sibling model gets one attempt
   * — a peak on one model is often not a peak on the other. Everything else is
   * final on the first attempt: a 429 means the quota is gone, so retrying only
   * burns the rest of the run's budget, and an invalid request or a rejected key
   * cannot succeed by being repeated.
   *
   * The response names the model that actually answered, so a fallback is visible
   * to the caller rather than silently attributed to the configured alias.
   *
   * Retry orchestration lives here rather than in each caller, which the provider
   * design otherwise avoids. It is safe for this adapter because `complete()` is a
   * single stateless request: there is no committed side effect a re-send could
   * duplicate, and keeping it here covers every caller (extraction hook,
   * regeneration CLI) without a second copy of the policy.
   */
  async complete(request: LlmRequest): Promise<LlmResponse> {
    const startedAt = Date.now();

    let lastError: unknown;
    for (let attempt = 0; attempt <= TRANSIENT_MAX_RETRIES; attempt += 1) {
      if (attempt > 0) {
        await this.sleep(TRANSIENT_RETRY_DELAY_MS);
      }
      try {
        return await this.callOnce(request, this.model, startedAt);
      } catch (error) {
        if (!isTransient(error)) {
          throw error;
        }
        lastError = error;
      }
    }

    const fallback = fallbackModelRef(this.model);
    try {
      return await this.callOnce(request, fallback, startedAt);
    } catch (error) {
      // The fallback's failure is the latest fact; the primary's is not more true.
      throw error ?? lastError;
    }
  }

  /** One request to one model. Classification only; no retry lives here. */
  private async callOnce(
    request: LlmRequest,
    model: LlmModelRef,
    startedAt: number,
  ): Promise<LlmResponse> {
    const { status, body } = await this.transport.send(generateContentUrl(model.vendorModelId), {
      body: JSON.stringify(buildRequestBody(request)),
      headers: { 'content-type': 'application/json' },
      signal: buildSignal(request, this.config),
    });

    if (status < 200 || status >= 300) {
      throw classifyHttpFailure(status, body);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new LlmError('invalid_response', 'Gemini response was not valid JSON', {
        providerId: 'gemini',
        statusCode: status,
      });
    }

    if (!isRecord(parsed)) {
      throw new LlmError('invalid_response', 'Gemini response was not an object', {
        providerId: 'gemini',
        statusCode: status,
      });
    }

    // A blocked prompt comes back with no candidates and a documented reason.
    // It is an error, never a response with fabricated text (Section 11.1.3).
    const feedback = parsed['promptFeedback'];
    if (isRecord(feedback)) {
      const blockReason = feedback['blockReason'];
      if (typeof blockReason === 'string' && blockReason !== '') {
        throw new LlmError('invalid_request', `Gemini blocked the prompt (${blockReason})`, {
          providerId: 'gemini',
          statusCode: status,
        });
      }
    }

    const candidates = parsed['candidates'];
    if (!Array.isArray(candidates)) {
      throw new LlmError('invalid_response', 'Gemini response was missing candidates', {
        providerId: 'gemini',
        statusCode: status,
      });
    }

    const text = extractCandidateText(candidates);
    if (text.trim() === '') {
      throw new LlmEmptyResponseError('Gemini returned no candidate text', {
        providerId: 'gemini',
        statusCode: status,
      });
    }

    const firstCandidate = candidates[0];
    const finishReason = isRecord(firstCandidate) ? firstCandidate['finishReason'] : undefined;

    const rawUsage = parsed['usageMetadata'];
    const usage: LlmUsage = isRecord(rawUsage)
      ? {
          inputTokens: tokenOrNull(rawUsage['promptTokenCount']),
          outputTokens: tokenOrNull(rawUsage['candidatesTokenCount']),
          totalTokens: tokenOrNull(rawUsage['totalTokenCount']),
        }
      : { inputTokens: null, outputTokens: null, totalTokens: null };

    return {
      text,
      model: model.name,
      usage,
      truncated: truncatedFromFinishReason(finishReason),
      durationMs: Date.now() - startedAt,
    };
  }
}
