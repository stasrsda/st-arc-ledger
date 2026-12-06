/**
 * Optional Enhancement Slot 2: Embedding Recall (ArcLedger v2)
 *
 * Default-disabled (`enabled: false`) semantic vector indexing and cosine recall slot.
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Features:
 * - Zero network requests and zero errors when disabled.
 * - Supports both `provider: 'gemini'` (`:embedContent` / `:batchEmbedContents` with
 *   `outputDimensionality`) and `provider: 'openai'` (`/embeddings` with `dimensions`).
 * - Incremental indexing via `fnv1aHash` (`textHash` unchanged records are skipped).
 * - Cosine-similarity `searchTopK` ranked descending.
 * - Review Focus #5: structured visible error diagnostics (`onError`) + `STRICT_SLOT_HALT`
 *   in strict mode, and backfill-only exponential 429 backoff (`isBackfill: true`).
 */

import { fnv1aHash } from './message-key.js';
import {
  buildSlotDiagnostic,
  executeSlotJsonRequest,
  resolveSlotFailure,
} from './decision-router.js';

export const DEFAULT_EMBEDDING_RECALL_CONFIG = Object.freeze({
  enabled: false,
  provider: 'gemini',
  baseUrl: '',
  apiKey: '',
  model: 'gemini-embedding-001',
  dimensions: 768,
  strictHaltOnError: false,
  timeoutMs: 600000,
});

const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';
const EMBED_BATCH_SIZE = 50;

function attachNonEnumerableMeta(target, meta) {
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue;
    Object.defineProperty(target, key, {
      value,
      enumerable: false,
      configurable: true,
    });
  }
  return target;
}

function isValidVector(vec) {
  return Array.isArray(vec) && vec.length > 0 && vec.every(v => typeof v === 'number' && Number.isFinite(v));
}

function cloneExistingStore(existingStore) {
  const out = {};
  if (!existingStore || typeof existingStore !== 'object' || Array.isArray(existingStore)) {
    return out;
  }
  for (const [id, entry] of Object.entries(existingStore)) {
    if (entry && typeof entry === 'object' && isValidVector(entry.vec) && typeof entry.textHash === 'string') {
      out[id] = { vec: [...entry.vec], textHash: entry.textHash };
    }
  }
  return out;
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = Number(a[i]);
    const bv = Number(b[i]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function resolveEmbeddingProvider(cfg) {
  if (cfg.provider === 'openai') return 'openai';
  if (cfg.provider === 'gemini') return 'gemini';
  const rawBase = String(cfg.baseUrl || '').trim();
  if (rawBase && !/generativelanguage\.googleapis\.com/i.test(rawBase)) {
    return 'openai';
  }
  return 'gemini';
}

function buildEmbeddingRequest(cfg, texts) {
  const provider = resolveEmbeddingProvider(cfg);
  const apiKey = String(cfg.apiKey || '').trim();
  const dimensions = Number.isFinite(Number(cfg.dimensions)) && Number(cfg.dimensions) > 0
    ? Math.floor(Number(cfg.dimensions))
    : undefined;

  if (provider === 'openai') {
    const rawBase = String(cfg.baseUrl || '').trim() || OPENAI_DEFAULT_BASE;
    const cleanBase = rawBase.replace(/\/+$/, '');
    const endpoint = cleanBase.endsWith('/embeddings') ? cleanBase : `${cleanBase}/embeddings`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const body = {
      model: String(cfg.model || 'text-embedding-3-small').trim(),
      input: texts.length === 1 ? texts[0] : texts,
    };
    if (dimensions !== undefined) body.dimensions = dimensions;
    return { provider, endpoint, headers, body };
  }

  const rawBase = String(cfg.baseUrl || '').trim() || GEMINI_DEFAULT_BASE;
  const cleanBase = rawBase.replace(/\/+$/, '');
  const model = String(cfg.model || DEFAULT_EMBEDDING_RECALL_CONFIG.model).trim();
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  if (texts.length === 1) {
    const endpoint = cleanBase.endsWith(':embedContent')
      ? cleanBase
      : `${cleanBase}/models/${encodeURIComponent(model)}:embedContent`;
    const body = {
      model: `models/${model}`,
      content: { parts: [{ text: texts[0] }] },
    };
    if (dimensions !== undefined) body.outputDimensionality = dimensions;
    return { provider, endpoint, headers, body };
  }

  const endpoint = cleanBase.endsWith(':batchEmbedContents')
    ? cleanBase
    : `${cleanBase}/models/${encodeURIComponent(model)}:batchEmbedContents`;
  const body = {
    requests: texts.map(text => {
      const req = {
        model: `models/${model}`,
        content: { parts: [{ text }] },
      };
      if (dimensions !== undefined) req.outputDimensionality = dimensions;
      return req;
    }),
  };
  return { provider, endpoint, headers, body };
}

function parseEmbeddingVectors(provider, data, expectedCount, status, rawText) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'embedding_recall',
        status,
        category: 'invalid_response',
        message: 'Embedding response root must be a JSON object',
        rawSnippet: rawText,
      }),
    };
  }

  if (data.promptFeedback?.blockReason) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'embedding_recall',
        status,
        category: 'safety_refusal',
        message: `Embedding blocked by safety policy: ${data.promptFeedback.blockReason}`,
        rawSnippet: rawText,
      }),
    };
  }

  let vectors = null;
  if (provider === 'openai') {
    if (Array.isArray(data.data)) {
      const sorted = [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
      vectors = sorted.map(item => item?.embedding);
    }
  } else {
    if (expectedCount === 1 && data.embedding && Array.isArray(data.embedding.values)) {
      vectors = [data.embedding.values];
    } else if (Array.isArray(data.embeddings)) {
      vectors = data.embeddings.map(item => item?.values);
    }
  }

  if (!Array.isArray(vectors) || vectors.length !== expectedCount || vectors.some(v => !isValidVector(v))) {
    return {
      ok: false,
      diagnostic: buildSlotDiagnostic({
        slot: 'embedding_recall',
        status,
        category: 'invalid_response',
        message: `Invalid embedding vectors (expected ${expectedCount})`,
        rawSnippet: rawText,
      }),
    };
  }

  return { ok: true, vectors };
}

/**
 * Creates an optional Embedding Recall slot client.
 *
 * @param {object} [config]
 * @param {object} [deps]
 */
export function createEmbeddingRecall(config = {}, { fetchImpl, onError, backoffBaseMs } = {}) {
  const rawCfg = config && typeof config === 'object' ? config : {};
  const provider = rawCfg.provider === 'openai'
    ? 'openai'
    : (rawCfg.provider || DEFAULT_EMBEDDING_RECALL_CONFIG.provider);
  const defaultModel = provider === 'openai'
    ? 'text-embedding-3-small'
    : DEFAULT_EMBEDDING_RECALL_CONFIG.model;
  const resolvedModel = String(rawCfg.model || '').trim() || defaultModel;
  const cfg = {
    ...DEFAULT_EMBEDDING_RECALL_CONFIG,
    ...rawCfg,
    provider,
    model: resolvedModel,
  };

  const isEnabled = () => Boolean(cfg.enabled);

  async function embedBatch(texts, { isBackfill = false, signal, buildFallback }) {
    const req = buildEmbeddingRequest(cfg, texts);
    const httpRes = await executeSlotJsonRequest({
      slot: 'embedding_recall',
      endpoint: req.endpoint,
      headers: req.headers,
      body: req.body,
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

    const parsed = parseEmbeddingVectors(req.provider, httpRes.data, texts.length, httpRes.status, httpRes.rawText);
    if (!parsed.ok) {
      return {
        ok: false,
        result: resolveSlotFailure({
          diag: parsed.diagnostic,
          strictHaltOnError: cfg.strictHaltOnError,
          onError,
          buildFallback,
        }),
      };
    }

    return { ok: true, vectors: parsed.vectors };
  }

  return {
    isEnabled,

    async testConnection({ signal } = {}) {
      if (!isEnabled()) {
        return { ok: false, latencyMs: 0 };
      }
      const start = Date.now();
      const res = await embedBatch(['ping'], {
        isBackfill: false,
        signal,
        buildFallback: (diag, extra) => ({
          ok: false,
          latencyMs: Date.now() - start,
          ...(diag ? { error: diag } : {}),
          ...(extra?.aborted ? { aborted: true } : {}),
        }),
      });
      if (!res.ok) return res.result;
      return {
        ok: true,
        dimensions: res.vectors[0].length,
        latencyMs: Date.now() - start,
      };
    },

    async indexRecords(records = [], { existingStore = {}, isBackfill = false, signal } = {}) {
      const store = cloneExistingStore(existingStore);
      if (!isEnabled() || !Array.isArray(records) || records.length === 0) {
        return store;
      }

      const pending = [];
      for (const rec of records) {
        if (!rec || typeof rec !== 'object') continue;
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        const text = String(rec.text ?? rec.fact ?? rec.summary ?? rec.content ?? '').trim();
        if (!id || !text) continue;

        const textHash = fnv1aHash(text);
        const existing = store[id];
        if (existing && existing.textHash === textHash && isValidVector(existing.vec)) {
          continue;
        }
        pending.push({ id, text, textHash });
      }

      if (pending.length === 0) {
        return store;
      }

      for (let i = 0; i < pending.length; i += EMBED_BATCH_SIZE) {
        const chunk = pending.slice(i, i + EMBED_BATCH_SIZE);
        const batchRes = await embedBatch(
          chunk.map(item => item.text),
          {
            isBackfill,
            signal,
            buildFallback: (diag, extra) =>
              attachNonEnumerableMeta(cloneExistingStore(store), {
                fallback: true,
                error: diag,
                aborted: extra?.aborted,
              }),
          },
        );
        if (!batchRes.ok) {
          return batchRes.result;
        }
        chunk.forEach((item, idx) => {
          store[item.id] = {
            vec: batchRes.vectors[idx],
            textHash: item.textHash,
          };
        });
      }

      return store;
    },

    async searchTopK(queryText = '', vectorStore = {}, { topK = 30, signal } = {}) {
      const cleanQuery = String(queryText ?? '').trim();
      if (!isEnabled() || !cleanQuery || !vectorStore || typeof vectorStore !== 'object') {
        return [];
      }

      const entries = vectorStore instanceof Map
        ? Array.from(vectorStore.entries())
        : Object.entries(vectorStore);
      const validEntries = entries.filter(([id, entry]) => Boolean(id) && isValidVector(entry?.vec));
      if (validEntries.length === 0) {
        return [];
      }

      const queryRes = await embedBatch([cleanQuery], {
        isBackfill: false,
        signal,
        buildFallback: (diag, extra) =>
          attachNonEnumerableMeta([], {
            fallback: true,
            error: diag,
            aborted: extra?.aborted,
          }),
      });
      if (!queryRes.ok) {
        return queryRes.result;
      }

      const queryVec = queryRes.vectors[0];
      const limit = Number.isFinite(Number(topK)) && Number(topK) > 0 ? Math.floor(Number(topK)) : 30;

      return validEntries
        .map(([id, entry]) => ({
          id,
          score: cosineSimilarity(queryVec, entry.vec),
        }))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.id.localeCompare(b.id);
        })
        .slice(0, limit);
    },
  };
}
