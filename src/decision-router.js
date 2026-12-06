/**
 * Optional Enhancement Slot 1: Decision Router (ArcLedger v2)
 *
 * Default-disabled (`enabled: false`) auxiliary routing / write-audit / rerank slot.
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Features:
 * - Zero network requests and zero errors when disabled.
 * - Concurrent boolean + score decisions (`trigger_deep_recall`, `scene_changed`, `cand_*`)
 *   in a single request (`evaluateTurnRouting`).
 * - Pre-flight Ruling 3 write-draft audit contract (`auditWriteDraft`).
 * - Archived candidate reranking (`rerankArchived`) and connectivity probe (`testConnection`).
 * - Review Focus #5: structured visible error diagnostics (`onError`) + `STRICT_SLOT_HALT`
 *   in strict mode, and backfill-only exponential 429 backoff (`isBackfill: true`).
 */

import { detectSafetyRefusal, parseRobustJson } from './llm-agents.js';

export const DEFAULT_DECISION_ROUTER_CONFIG = Object.freeze({
  enabled: false,
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiKey: '',
  model: 'gemini-decision-1',
  strictHaltOnError: false,
  timeoutMs: 8000,
});

const DEFAULT_BACKOFF_BASE_MS = 400;
const MAX_BACKFILL_RETRIES = 3;
const VALID_FRAMES = new Set(['present', 'flashback', 'dream', 'hypothetical', 'ooc']);
const SAFETY_FINISH_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'RECITATION', 'SPII', 'BLOCKLIST']);
const SAFETY_STATUS_BODY_RE = /(safety|policy|blocked|prohibited|moderation|content[_ ]?filter|harm|refus)/i;

function sleepWithSignal(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function buildSlotDiagnostic({ slot, status = null, category, message, rawSnippet = '' }) {
  return {
    slot,
    status: typeof status === 'number' ? status : null,
    category,
    message: String(message || 'Slot request failed'),
    rawSnippet: String(rawSnippet || '').slice(0, 300),
    timestamp: Date.now(),
  };
}

export function createStrictHaltError(diag) {
  const err = new Error(`STRICT_SLOT_HALT: [${diag.slot}] ${diag.category} — ${diag.message}`);
  err.diagnostic = diag;
  return err;
}

export function resolveSlotFailure({ diag, strictHaltOnError, onError, buildFallback }) {
  if (typeof onError === 'function') {
    onError(diag);
  }
  if (strictHaltOnError === true) {
    throw createStrictHaltError(diag);
  }
  return buildFallback(diag);
}

function classifyNonOkHttpResponse(slot, status, rawText) {
  if (status === 429) {
    return buildSlotDiagnostic({
      slot,
      status: 429,
      category: 'rate_limit',
      message: 'HTTP 429 rate limit exceeded',
      rawSnippet: rawText,
    });
  }
  if (status === 401) {
    return buildSlotDiagnostic({
      slot,
      status: 401,
      category: 'auth',
      message: 'HTTP 401 unauthorized',
      rawSnippet: rawText,
    });
  }
  if (status === 403) {
    const isSafety = SAFETY_STATUS_BODY_RE.test(rawText) || detectSafetyRefusal(rawText).refused;
    return buildSlotDiagnostic({
      slot,
      status: 403,
      category: isSafety ? 'safety_refusal' : 'auth',
      message: isSafety ? 'HTTP 403 blocked by safety policy' : 'HTTP 403 forbidden',
      rawSnippet: rawText,
    });
  }
  const isSafety = SAFETY_STATUS_BODY_RE.test(rawText) || detectSafetyRefusal(rawText).refused;
  return buildSlotDiagnostic({
    slot,
    status,
    category: isSafety ? 'safety_refusal' : 'invalid_response',
    message: isSafety ? `HTTP ${status} safety refusal` : `HTTP ${status} error response`,
    rawSnippet: rawText,
  });
}

/**
 * Shared HTTP JSON transport for optional enhancement slots with timeout,
 * external AbortSignal support, backfill-only 429 exponential backoff,
 * and structured error diagnostics (Review Focus #5).
 */
export async function executeSlotJsonRequest({
  slot,
  endpoint,
  headers,
  body,
  timeoutMs = 8000,
  isBackfill = false,
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  fetchImpl,
  signal,
}) {
  if (signal?.aborted) {
    return { ok: false, aborted: true };
  }

  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot,
        status: null,
        category: 'cors_or_network',
        message: 'Fetch implementation is unavailable',
      }),
    };
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
  const baseBackoff = Number.isFinite(Number(backoffBaseMs)) && Number(backoffBaseMs) >= 0
    ? Number(backoffBaseMs)
    : DEFAULT_BACKOFF_BASE_MS;
  const maxAttempts = isBackfill === true ? 1 + MAX_BACKFILL_RETRIES : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }

    const timeoutCtrl = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => timeoutCtrl.abort();
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutCtrl.abort();
    }, effectiveTimeout);
    signal?.addEventListener?.('abort', onExternalAbort, { once: true });

    let shouldRetry429 = false;
    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        signal: timeoutCtrl.signal,
        body: JSON.stringify(body),
      });

      const rawText = typeof res.text === 'function'
        ? await res.text()
        : JSON.stringify(await res.json());

      if (signal?.aborted && !timedOut) {
        return { ok: false, aborted: true };
      }

      if (!res.ok) {
        if (res.status === 429 && isBackfill === true && attempt < maxAttempts - 1) {
          shouldRetry429 = true;
        } else {
          return {
            ok: false,
            diagnostic: classifyNonOkHttpResponse(slot, res.status, rawText),
          };
        }
      } else {
        let data;
        try {
          data = JSON.parse(rawText);
        } catch (parseErr) {
          return {
            ok: false,
            diagnostic: buildSlotDiagnostic({
              slot,
              status: res.status,
              category: 'invalid_response',
              message: `Malformed JSON response: ${parseErr.message}`,
              rawSnippet: rawText,
            }),
          };
        }
        return { ok: true, status: res.status, rawText, data };
      }
    } catch (err) {
      if (signal?.aborted && !timedOut) {
        return { ok: false, aborted: true };
      }
      if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        return {
          ok: false,
          diagnostic: buildSlotDiagnostic({
            slot,
            status: null,
            category: 'timeout',
            message: `Request timed out after ${effectiveTimeout}ms`,
          }),
        };
      }
      return {
        ok: false,
        diagnostic: buildSlotDiagnostic({
          slot,
          status: null,
          category: 'cors_or_network',
          message: err?.message || 'Network or CORS error',
          rawSnippet: err?.stack || err?.message || '',
        }),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onExternalAbort);
    }

    if (shouldRetry429) {
      await sleepWithSignal(baseBackoff * (2 ** attempt), signal);
    }
  }

  return {
    ok: false,
    diagnostic: buildSlotDiagnostic({
      slot,
      status: 429,
      category: 'rate_limit',
      message: 'HTTP 429 rate limit exceeded after backfill retries',
    }),
  };
}

function isOpenAiStyleConfig(cfg) {
  if (cfg.provider === 'openai') return true;
  if (cfg.provider === 'gemini') return false;
  const base = String(cfg.baseUrl || '');
  if (/generativelanguage\.googleapis\.com/i.test(base)) return false;
  if (/\/chat\/completions$/i.test(base)) return true;
  if (/\/v1$/i.test(base) && !/gemini/i.test(String(cfg.model || ''))) return true;
  return false;
}

function isNativeDecisionsApiConfig(cfg) {
  if (isOpenAiStyleConfig(cfg)) return false;
  return /decision/i.test(String(cfg.model || ''));
}

function buildRouterTransport(cfg, systemPrompt, userPrompt, nativeDecisionsSpec = null) {
  const cleanBase = String(cfg.baseUrl || DEFAULT_DECISION_ROUTER_CONFIG.baseUrl)
    .trim()
    .replace(/\/+$/, '');
  const model = String(cfg.model || DEFAULT_DECISION_ROUTER_CONFIG.model).trim();
  const apiKey = String(cfg.apiKey || '').trim();

  if (isOpenAiStyleConfig(cfg)) {
    const endpoint = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : `${cleanBase}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return {
      endpoint,
      headers,
      body: {
        model,
        temperature: 0,
        max_tokens: 600,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      },
    };
  }

  if (isNativeDecisionsApiConfig(cfg) && nativeDecisionsSpec) {
    const endpoint = cleanBase.endsWith('/decisions:create')
      ? cleanBase
      : `${cleanBase}/decisions:create`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    return {
      endpoint,
      headers,
      body: {
        model,
        input: String(nativeDecisionsSpec.input || ''),
        questions: nativeDecisionsSpec.questions || {},
      },
    };
  }

  const endpoint = cleanBase.endsWith(':generateContent')
    ? cleanBase
    : `${cleanBase}/models/${encodeURIComponent(model)}:generateContent`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  return {
    endpoint,
    headers,
    body: {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
      },
    },
  };
}

function extractRouterJsonPayload(data, status, rawText) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'invalid_response',
        message: 'Decision router response root must be a JSON object',
        rawSnippet: rawText,
      }),
    };
  }

  if (data.promptFeedback?.blockReason) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'safety_refusal',
        message: `Blocked by Gemini promptFeedback: ${data.promptFeedback.blockReason}`,
        rawSnippet: rawText,
      }),
    };
  }

  const geminiCandidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
  if (geminiCandidate?.finishReason && SAFETY_FINISH_REASONS.has(geminiCandidate.finishReason)) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'safety_refusal',
        message: `Blocked by Gemini finishReason: ${geminiCandidate.finishReason}`,
        rawSnippet: rawText,
      }),
    };
  }

  const openAiChoice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (openAiChoice?.finish_reason === 'content_filter') {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'safety_refusal',
        message: 'Blocked by content_filter',
        rawSnippet: rawText,
      }),
    };
  }

  if (data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers)) {
    const mapped = {};
    for (const [qid, ans] of Object.entries(data.answers)) {
      if (!ans || typeof ans !== 'object') continue;
      if (typeof ans.noul === 'number') mapped[qid] = ans.noul >= 0.5;
      else if (typeof ans.score === 'number') mapped[qid] = ans.score;
      else if (typeof ans.choice === 'string') mapped[qid] = ans.choice;
      else if (ans.value !== undefined) mapped[qid] = ans.value;
    }
    return { ok: true, payload: { decisions: mapped } };
  }

  let extractedText = null;
  if (Array.isArray(geminiCandidate?.content?.parts)) {
    extractedText = geminiCandidate.content.parts
      .map(p => (typeof p?.text === 'string' ? p.text : ''))
      .join('')
      .trim();
  } else if (typeof openAiChoice?.message?.content === 'string') {
    extractedText = openAiChoice.message.content.trim();
  } else if (
    data.decisions ||
    data.trigger_deep_recall !== undefined ||
    data.triggerDeepRecall !== undefined ||
    data.ok !== undefined ||
    data.rankedIds !== undefined ||
    data.scores !== undefined
  ) {
    return { ok: true, payload: data };
  }

  if (!extractedText) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'invalid_response',
        message: 'Empty content in decision router response',
        rawSnippet: rawText,
      }),
    };
  }

  const refusal = detectSafetyRefusal(extractedText);
  if (refusal.refused) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'safety_refusal',
        message: `Safety refusal detected (${refusal.matchedPattern})`,
        rawSnippet: extractedText,
      }),
    };
  }

  try {
    return { ok: true, payload: parseRobustJson(extractedText) };
  } catch (err) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'decision_router',
        status,
        category: 'invalid_response',
        message: `Failed to parse decision JSON: ${err.message}`,
        rawSnippet: extractedText,
      }),
    };
  }
}

function parseBoolDecision(val) {
  if (typeof val === 'boolean') return val;
  if (val && typeof val === 'object') {
    for (const key of ['bool', 'value', 'decision']) {
      if (val[key] !== undefined) return parseBoolDecision(val[key]);
    }
  }
  if (typeof val === 'number') return val >= 0.5;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'no' || s === '0') return false;
  }
  return undefined;
}

function parseScoreDecision(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object') {
    for (const key of ['score', 'value', 'prob', 'confidence']) {
      if (val[key] !== undefined) return parseScoreDecision(val[key]);
    }
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizeCandidateList(candidates) {
  if (!Array.isArray(candidates)) return [];
  const out = [];
  const seen = new Set();
  for (const item of candidates) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      text: typeof item === 'object' ? (item.text ?? item.summary ?? item.fact ?? '') : '',
    });
  }
  return out;
}

function extractCandidateScores(root, normalizedCandidates) {
  const scores = {};
  const idSet = new Set(normalizedCandidates.map(c => c.id));
  const rawScoresObj = root.scores && typeof root.scores === 'object' ? root.scores : {};

  normalizedCandidates.forEach((cand, idx) => {
    const rawVal =
      root[`cand_${cand.id}`] ??
      root[`cand_${idx}`] ??
      rawScoresObj[cand.id] ??
      root[cand.id];
    const parsed = parseScoreDecision(rawVal);
    if (parsed !== undefined) {
      scores[cand.id] = parsed;
    }
  });

  // Also capture any cand_<id> keys matching candidates
  for (const [k, v] of Object.entries(root)) {
    if (!k.startsWith('cand_')) continue;
    const suffix = k.slice(5);
    if (idSet.has(suffix) && scores[suffix] === undefined) {
      const parsed = parseScoreDecision(v);
      if (parsed !== undefined) scores[suffix] = parsed;
    }
  }

  return scores;
}

function rankCandidateIdsByScores(normalizedCandidates, scores) {
  return normalizedCandidates
    .map((c, idx) => ({
      id: c.id,
      idx,
      hasScore: Object.prototype.hasOwnProperty.call(scores, c.id),
      score: Object.prototype.hasOwnProperty.call(scores, c.id) ? scores[c.id] : -Infinity,
    }))
    .sort((a, b) => {
      if (a.hasScore !== b.hasScore) return a.hasScore ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return a.idx - b.idx;
    })
    .map(item => item.id);
}

/**
 * Creates an optional Decision Router slot client.
 *
 * @param {object} [config]
 * @param {object} [deps]
 */
export function createDecisionRouter(config = {}, { fetchImpl, onError, backoffBaseMs } = {}) {
  const cfg = { ...DEFAULT_DECISION_ROUTER_CONFIG, ...(config || {}) };

  const isEnabled = () => Boolean(cfg.enabled);

  async function runPrompt({ systemPrompt, userPrompt, nativeDecisionsSpec = null, isBackfill = false, signal, buildFallback }) {
    const transport = buildRouterTransport(cfg, systemPrompt, userPrompt, nativeDecisionsSpec);
    const httpRes = await executeSlotJsonRequest({
      slot: 'decision_router',
      endpoint: transport.endpoint,
      headers: transport.headers,
      body: transport.body,
      timeoutMs: cfg.timeoutMs,
      isBackfill,
      backoffBaseMs,
      fetchImpl,
      signal,
    });

    if (!httpRes.ok) {
      if (httpRes.aborted) {
        return { ok: false, result: buildFallback(undefined, { aborted: true }) };
      }
      return {
        ok: false,
        result: resolveSlotFailure({
          diag: httpRes.diagnostic,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback,
        }),
      };
    }

    const extracted = extractRouterJsonPayload(httpRes.data, httpRes.status, httpRes.rawText);
    if (!extracted.ok) {
      return {
        ok: false,
        result: resolveSlotFailure({
          diag: extracted.diagnostic,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback,
        }),
      };
    }

    return { ok: true, status: httpRes.status, rawText: httpRes.rawText, payload: extracted.payload };
  }

  return {
    isEnabled,

    async testConnection({ signal } = {}) {
      if (!isEnabled()) {
        return { ok: false, latencyMs: 0 };
      }
      const start = Date.now();
      const res = await runPrompt({
        systemPrompt: 'Respond with JSON {"ok": true}.',
        userPrompt: '{"ping": true}',
        nativeDecisionsSpec: {
          input: 'Health check ping for ArcLedger Decision Router.',
          questions: {
            ok: {
              type: 'noul',
              instructions: 'Is this a valid health check ping?',
            },
          },
        },
        signal,
        buildFallback: (diag, extra) => ({
          ok: false,
          latencyMs: Date.now() - start,
          ...(diag ? { error: diag } : {}),
          ...(extra?.aborted ? { aborted: true } : {}),
        }),
      });
      if (!res.ok) return res.result;
      return { ok: true, latencyMs: Date.now() - start };
    },

    async evaluateTurnRouting({ contextText = '', candidates = [], isBackfill = false, signal } = {}) {
      const normalized = normalizeCandidateList(candidates);
      const makeFallback = (diag, extra) => ({
        triggerDeepRecall: false,
        sceneChanged: false,
        rankedCandidateIds: normalized.map(c => c.id),
        scores: {},
        fallback: true,
        ...(diag ? { error: diag } : {}),
        ...(extra?.aborted ? { aborted: true } : {}),
      });

      if (!isEnabled()) {
        return makeFallback();
      }

      const systemPrompt = [
        'You are a fast RP memory decision router. Output ONLY valid JSON.',
        'Evaluate concurrently in a single JSON object:',
        '- "trigger_deep_recall": boolean',
        '- "scene_changed": boolean',
        '- "cand_<id>": relevance score in [0, 1] for each candidate ID provided.',
      ].join('\n');

      const userPrompt = JSON.stringify({
        contextText,
        candidates: normalized.map(c => ({ key: `cand_${c.id}`, id: c.id, text: c.text })),
      });

      const nativeQuestions = {
        trigger_deep_recall: {
          type: 'noul',
          instructions: 'Does the latest RP turn contain subtext, unresolved tension, an old item/person/promise cue, or require deep memory recall?',
        },
        scene_changed: {
          type: 'noul',
          instructions: 'Did the scene location or active characters change in this turn?',
        },
      };
      for (const c of normalized.slice(0, 80)) {
        nativeQuestions[`cand_${c.id}`] = {
          type: 'score',
          instructions: `How strongly does this turn resonate with memory candidate [${c.id}]: ${c.text.slice(0, 260)}?`,
          criteria: {
            0: 'Unrelated to this turn.',
            1: 'Weakly or tangentially related.',
            2: 'Clearly relevant context or emotional resonance.',
            3: 'Directly triggered subtext, promise, or must-recall memory.',
          },
        };
      }

      const res = await runPrompt({
        systemPrompt,
        userPrompt,
        nativeDecisionsSpec: {
          input: String(contextText || '(empty turn)').slice(0, 48000),
          questions: nativeQuestions,
        },
        isBackfill,
        signal,
        buildFallback: makeFallback,
      });
      if (!res.ok) return res.result;

      const root =
        res.payload.decisions && typeof res.payload.decisions === 'object'
          ? res.payload.decisions
          : res.payload;
      const triggerVal = parseBoolDecision(root.trigger_deep_recall ?? root.triggerDeepRecall);
      const sceneVal = parseBoolDecision(root.scene_changed ?? root.sceneChanged);
      const scores = extractCandidateScores(root, normalized);
      const hasAnyRoutingSignal =
        triggerVal !== undefined ||
        sceneVal !== undefined ||
        Object.keys(scores).length > 0;

      if (!hasAnyRoutingSignal) {
        const diag = buildSlotDiagnostic({
          slot: 'decision_router',
          status: res.status,
          category: 'invalid_response',
          message: 'Decision router response missing routing fields',
          rawSnippet: res.rawText,
        });
        return resolveSlotFailure({
          diag,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback: makeFallback,
        });
      }

      return {
        triggerDeepRecall: Boolean(triggerVal),
        sceneChanged: Boolean(sceneVal),
        rankedCandidateIds: rankCandidateIdsByScores(normalized, scores),
        scores,
      };
    },

    async auditWriteDraft({ floorText = '', draft = {}, presentPeers = [], isBackfill = false, signal } = {}) {
      const makeFallback = (diag, extra) => ({
        ok: true,
        fallback: true,
        ...(diag ? { error: diag } : {}),
        ...(extra?.aborted ? { aborted: true } : {}),
      });

      if (!isEnabled()) {
        return makeFallback();
      }

      const systemPrompt = [
        'You audit an RP memory write draft against the original floor text and presentPeers.',
        'Output ONLY valid JSON: { "ok": boolean, "frame"?: "present"|"flashback"|"dream"|"hypothetical"|"ooc", "knownByOverrides"?: { [obsId]: string[] }, "rejectReason"?: string }.',
      ].join('\n');

      const userPrompt = JSON.stringify({ floorText, presentPeers, draft });

      const res = await runPrompt({
        systemPrompt,
        userPrompt,
        nativeDecisionsSpec: {
          input: `Floor text:\n${String(floorText || '').slice(0, 12000)}\n\nPresent peers: ${JSON.stringify(presentPeers)}\n\nDraft:\n${JSON.stringify(draft).slice(0, 12000)}`,
          questions: {
            ok: {
              type: 'noul',
              instructions: 'Is this memory write draft factual, grounded in the floor text, and free of hallucination or melodramatic purple prose?',
            },
            frame: {
              type: 'choice',
              instructions: 'Which narrative reality frame does this floor belong to?',
              criteria: {
                present: 'Happening in present story reality.',
                flashback: 'A past memory or flashback.',
                dream: 'A dream, nightmare, or illusion.',
                hypothetical: 'A hypothetical scenario or joke.',
                ooc: 'Out-of-character meta instruction.',
              },
            },
          },
        },
        isBackfill,
        signal,
        buildFallback: makeFallback,
      });
      if (!res.ok) return res.result;

      const root =
        res.payload.decisions && typeof res.payload.decisions === 'object'
          ? res.payload.decisions
          : res.payload;
      const okVal = parseBoolDecision(root.ok ?? root.approved);

      if (okVal === undefined) {
        const diag = buildSlotDiagnostic({
          slot: 'decision_router',
          status: res.status,
          category: 'invalid_response',
          message: 'auditWriteDraft response missing boolean ok field',
          rawSnippet: res.rawText,
        });
        return resolveSlotFailure({
          diag,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback: makeFallback,
        });
      }

      const out = { ok: okVal };
      if (typeof root.frame === 'string') {
        const normalizedFrame = root.frame.trim().toLowerCase();
        if (VALID_FRAMES.has(normalizedFrame)) out.frame = normalizedFrame;
      }
      if (root.knownByOverrides && typeof root.knownByOverrides === 'object' && !Array.isArray(root.knownByOverrides)) {
        const sanitized = {};
        for (const [obsId, peers] of Object.entries(root.knownByOverrides)) {
          if (Array.isArray(peers)) {
            sanitized[obsId] = peers.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim());
          }
        }
        if (Object.keys(sanitized).length > 0) {
          out.knownByOverrides = sanitized;
        }
      }
      if (!okVal && typeof root.rejectReason === 'string' && root.rejectReason.trim()) {
        out.rejectReason = root.rejectReason.trim();
      }
      return out;
    },

    async rerankArchived({ queryText = '', candidates = [], topK, signal } = {}) {
      const normalized = normalizeCandidateList(candidates);
      if (!isEnabled() || normalized.length === 0) {
        return {
          rankedIds: [],
          scores: {},
          ...(isEnabled() ? {} : { fallback: true }),
        };
      }

      const makeFallback = (diag, extra) => ({
        rankedIds: [],
        scores: {},
        fallback: true,
        ...(diag ? { error: diag } : {}),
        ...(extra?.aborted ? { aborted: true } : {}),
      });

      const systemPrompt = [
        'You rerank archived memory candidates against queryText.',
        'Output ONLY valid JSON containing "cand_<id>": number in [0, 1] for each candidate.',
      ].join('\n');
      const userPrompt = JSON.stringify({ queryText, candidates });

      const rerankQuestions = {};
      for (const c of normalized.slice(0, 80)) {
        rerankQuestions[`cand_${c.id}`] = {
          type: 'score',
          instructions: `How relevant is archived memory [${c.id}]: ${c.text.slice(0, 260)} to the query context?`,
          criteria: {
            0: 'Irrelevant.',
            1: 'Slightly related.',
            2: 'Relevant background.',
            3: 'Highly relevant or directly answers the subtext/query.',
          },
        };
      }

      const res = await runPrompt({
        systemPrompt,
        userPrompt,
        nativeDecisionsSpec: {
          input: String(queryText || '(empty query)').slice(0, 32000),
          questions: rerankQuestions,
        },
        isBackfill: false,
        signal,
        buildFallback: makeFallback,
      });
      if (!res.ok) return res.result;

      const root =
        res.payload.decisions && typeof res.payload.decisions === 'object'
          ? res.payload.decisions
          : res.payload;
      const scores = extractCandidateScores(root, normalized);
      const idSet = new Set(normalized.map(c => c.id));
      const explicitRanked = Array.isArray(root.rankedIds)
        ? root.rankedIds.map(x => (typeof x === 'string' ? x : x?.id)).filter(id => id && idSet.has(id))
        : [];

      if (Object.keys(scores).length === 0 && explicitRanked.length === 0) {
        const diag = buildSlotDiagnostic({
          slot: 'decision_router',
          status: res.status,
          category: 'invalid_response',
          message: 'rerankArchived response missing candidate scores or rankedIds',
          rawSnippet: res.rawText,
        });
        return resolveSlotFailure({
          diag,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback: makeFallback,
        });
      }

      let rankedIds = explicitRanked.length > 0
        ? explicitRanked
        : rankCandidateIdsByScores(normalized, scores);

      if (Number.isFinite(Number(topK)) && Number(topK) > 0) {
        rankedIds = rankedIds.slice(0, Math.floor(Number(topK)));
      }

      return { rankedIds, scores };
    },
  };
}
