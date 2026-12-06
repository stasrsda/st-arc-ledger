import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDecisionRouter } from '../src/decision-router.js';
import { createEmbeddingRecall } from '../src/embedding-recall.js';
import { fnv1aHash } from '../src/message-key.js';

function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(Object.entries(headers)),
    async text() {
      return raw;
    },
    async json() {
      return JSON.parse(raw);
    },
  };
}

describe('Task 9: Optional Enhancement Slots — Decision Router & Embedding Recall', () => {
  it('makes zero network requests and emits zero errors when disabled (default)', async () => {
    let fetchCalls = 0;
    const errors = [];
    const fetchImpl = async () => {
      fetchCalls++;
      throw new Error('should not fetch');
    };

    const router = createDecisionRouter(
      { enabled: false, strictHaltOnError: true },
      { fetchImpl, onError: d => errors.push(d) },
    );
    const embedder = createEmbeddingRecall(
      { enabled: false, strictHaltOnError: true },
      { fetchImpl, onError: d => errors.push(d) },
    );

    assert.equal(router.isEnabled(), false);
    assert.equal(embedder.isEnabled(), false);

    const connR = await router.testConnection();
    assert.equal(connR.ok, false);
    const routeRes = await router.evaluateTurnRouting({
      contextText: '她推开了门',
      candidates: [{ id: 'obs_1', text: '旧事' }],
    });
    assert.equal(routeRes.triggerDeepRecall, false);
    assert.equal(routeRes.sceneChanged, false);

    const auditRes = await router.auditWriteDraft({
      floorText: '测试楼层',
      draft: { observations: [] },
      presentPeers: ['user'],
    });
    assert.equal(auditRes.ok, true);
    assert.equal(auditRes.fallback, true);

    const rerankRes = await router.rerankArchived({
      queryText: '钥匙',
      candidates: [{ id: 'obs_1' }],
    });
    assert.deepEqual(rerankRes.rankedIds, []);

    const connE = await embedder.testConnection();
    assert.equal(connE.ok, false);
    const store = await embedder.indexRecords([{ id: 'obs_1', text: '测试' }]);
    assert.deepEqual(store, {});
    const hits = await embedder.searchTopK('测试', { obs_1: { vec: [1, 0], textHash: 'x' } });
    assert.deepEqual(hits, []);

    assert.equal(fetchCalls, 0);
    assert.equal(errors.length, 0);
  });

  it('DecisionRouter.evaluateTurnRouting parses concurrent bool + score decisions in one request and returns rankedCandidateIds', async () => {
    const capturedRequests = [];
    const fetchImpl = async (url, init) => {
      capturedRequests.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return makeJsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    trigger_deep_recall: true,
                    scene_changed: false,
                    cand_obs_1: 0.21,
                    cand_obs_2: 0.94,
                    cand_obs_3: 0.63,
                  }),
                },
              ],
            },
          },
        ],
      });
    };

    const router = createDecisionRouter(
      {
        enabled: true,
        apiKey: 'gk_test',
        model: 'gemini-decision-1',
      },
      { fetchImpl },
    );

    assert.equal(router.isEnabled(), true);
    const conn = await router.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(typeof conn.latencyMs, 'number');

    const res = await router.evaluateTurnRouting({
      contextText: '苏晚问起那把青铜钥匙的下落。',
      candidates: [
        { id: 'obs_1', text: '昨天吃了晚饭' },
        { id: 'obs_2', text: '三年前把青铜钥匙藏进暗格' },
        { id: 'obs_3', text: '苏晚曾怀疑抽屉被翻过' },
      ],
    });

    assert.equal(capturedRequests.length, 2); // 1 testConnection + 1 evaluateTurnRouting
    assert.match(capturedRequests[1].url, /\/decisions:create$/);
    const reqBody = capturedRequests[1].body;
    assert.equal(reqBody.model, 'gemini-decision-1');
    assert.equal(reqBody.questions.trigger_deep_recall.type, 'noul');
    assert.equal(reqBody.questions.cand_obs_2.type, 'score');
    assert.equal(res.triggerDeepRecall, true);
    assert.equal(res.sceneChanged, false);
    assert.deepEqual(res.rankedCandidateIds, ['obs_2', 'obs_3', 'obs_1']);
    assert.equal(res.scores.obs_2, 0.94);
    assert.equal(res.scores.obs_3, 0.63);
    assert.equal(res.scores.obs_1, 0.21);
  });

  it('DecisionRouter.auditWriteDraft supports Ruling 3 contract (ok, frame, knownByOverrides, rejectReason) and rerankArchived', async () => {
    let callIdx = 0;
    const fetchImpl = async () => {
      callIdx++;
      if (callIdx === 1) {
        return makeJsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      ok: true,
                      frame: 'flashback',
                      knownByOverrides: { obs_10: ['user'] },
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      if (callIdx === 2) {
        return makeJsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      ok: false,
                      rejectReason: 'hallucinated_present_peer',
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      return makeJsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    cand_obs_a: 0.3,
                    cand_obs_b: 0.95,
                    cand_obs_c: 0.72,
                  }),
                },
              ],
            },
          },
        ],
      });
    };

    const router = createDecisionRouter(
      { enabled: true, apiKey: 'gk_test' },
      { fetchImpl },
    );

    const audit1 = await router.auditWriteDraft({
      floorText: '她想起三年前那个雨夜。',
      draft: { observations: [{ id: 'obs_10', fact: '雨夜告别', knownBy: ['user', 'p_su'] }] },
      presentPeers: ['user'],
    });
    assert.equal(audit1.ok, true);
    assert.equal(audit1.frame, 'flashback');
    assert.deepEqual(audit1.knownByOverrides, { obs_10: ['user'] });

    const audit2 = await router.auditWriteDraft({
      floorText: '独自一人在房间。',
      draft: { observations: [] },
      presentPeers: ['user'],
    });
    assert.equal(audit2.ok, false);
    assert.equal(audit2.rejectReason, 'hallucinated_present_peer');

    const rerank = await router.rerankArchived({
      queryText: '银怀表',
      candidates: [
        { id: 'obs_a', summary: '喝茶' },
        { id: 'obs_b', summary: '银怀表刻字' },
        { id: 'obs_c', summary: '钟楼维修' },
      ],
      topK: 2,
    });
    assert.deepEqual(rerank.rankedIds, ['obs_b', 'obs_c']);
    assert.equal(rerank.scores.obs_b, 0.95);
  });

  it('Review Focus #5: DecisionRouter surfaces HTTP 429 diagnostics, retries only on isBackfill, and enforces STRICT_SLOT_HALT', async () => {
    const emitted = [];
    let attempt = 0;

    // 1. Non-backfill 429: does NOT retry, emits onError, returns fallback when strictHaltOnError: false
    const routerFallback = createDecisionRouter(
      { enabled: true, apiKey: 'k', strictHaltOnError: false },
      {
        backoffBaseMs: 1,
        onError: diag => emitted.push(diag),
        fetchImpl: async () => {
          attempt++;
          return makeJsonResponse({ error: { message: 'Quota exceeded' } }, { status: 429 });
        },
      },
    );

    const res429 = await routerFallback.evaluateTurnRouting({
      contextText: '你好',
      candidates: [{ id: 'obs_1', text: '测试' }],
      isBackfill: false,
    });
    assert.equal(attempt, 1);
    assert.equal(res429.fallback, true);
    assert.equal(res429.error.slot, 'decision_router');
    assert.equal(res429.error.status, 429);
    assert.equal(res429.error.category, 'rate_limit');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].category, 'rate_limit');

    // 2. Backfill 429: retries with backoff and succeeds on 3rd attempt
    let backfillAttempts = 0;
    const backfillEmitted = [];
    const routerBackfill = createDecisionRouter(
      { enabled: true, apiKey: 'k', strictHaltOnError: true },
      {
        backoffBaseMs: 2,
        onError: diag => backfillEmitted.push(diag),
        fetchImpl: async () => {
          backfillAttempts++;
          if (backfillAttempts < 3) {
            return makeJsonResponse('rate limited', { status: 429 });
          }
          return makeJsonResponse({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true }) }] } }],
          });
        },
      },
    );

    const backfillRes = await routerBackfill.auditWriteDraft({
      floorText: '补档楼层',
      draft: { observations: [] },
      presentPeers: ['user'],
      isBackfill: true,
    });
    assert.equal(backfillAttempts, 3);
    assert.equal(backfillRes.ok, true);
    assert.equal(backfillEmitted.length, 0);

    // 3. strictHaltOnError: true throws STRICT_SLOT_HALT on 403 safety/auth, 401 auth, timeout, and malformed JSON
    for (const scenario of [
      {
        name: '403 safety',
        expectedCategory: 'safety_refusal',
        fetchImpl: async () => makeJsonResponse({ error: { message: 'Request blocked by safety policy' } }, { status: 403 }),
      },
      {
        name: '403 auth',
        expectedCategory: 'auth',
        fetchImpl: async () => makeJsonResponse({ error: { message: 'Forbidden: invalid API key' } }, { status: 403 }),
      },
      {
        name: '200 safety blockReason',
        expectedCategory: 'safety_refusal',
        fetchImpl: async () => makeJsonResponse({ promptFeedback: { blockReason: 'SAFETY' } }, { status: 200 }),
      },
      {
        name: 'invalid JSON',
        expectedCategory: 'invalid_response',
        fetchImpl: async () => makeJsonResponse('not json at all', { status: 200 }),
      },
      {
        name: 'network error',
        expectedCategory: 'cors_or_network',
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      },
    ]) {
      const strictErrors = [];
      const strictRouter = createDecisionRouter(
        { enabled: true, apiKey: 'k', strictHaltOnError: true, timeoutMs: 200 },
        {
          backoffBaseMs: 1,
          onError: d => strictErrors.push(d),
          fetchImpl: scenario.fetchImpl,
        },
      );
      await assert.rejects(
        () => strictRouter.evaluateTurnRouting({ contextText: 'hi', candidates: [] }),
        err => {
          assert.match(err.message, /STRICT_SLOT_HALT/, `${scenario.name} should throw STRICT_SLOT_HALT`);
          assert.equal(err.diagnostic.category, scenario.expectedCategory, scenario.name);
          assert.equal(strictErrors.length, 1, scenario.name);
          return true;
        },
      );
    }

    // 4. Timeout diagnostic
    const timeoutErrors = [];
    const slowRouter = createDecisionRouter(
      { enabled: true, apiKey: 'k', strictHaltOnError: true, timeoutMs: 15 },
      {
        onError: d => timeoutErrors.push(d),
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
      },
    );
    await assert.rejects(
      () => slowRouter.testConnection(),
      err => {
        assert.match(err.message, /STRICT_SLOT_HALT/);
        assert.equal(err.diagnostic.category, 'timeout');
        assert.equal(timeoutErrors.length, 1);
        return true;
      },
    );
  });

  it('EmbeddingRecall supports OpenAI (/embeddings) & Gemini (:embedContent/:batchEmbedContents), skips unchanged textHash, and ranks cosine searchTopK', async () => {
    // 1. OpenAI provider: incremental textHash skip + cosine ranking
    const openAiCalls = [];
    const openAiEmbedder = createEmbeddingRecall(
      {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        model: 'text-embedding-3-small',
        dimensions: 3,
      },
      {
        fetchImpl: async (url, init) => {
          const body = JSON.parse(init.body);
          openAiCalls.push({ url, body, headers: init.headers });
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          return makeJsonResponse({
            data: inputs.map((text, index) => {
              let vec = [0, 0, 1];
              if (text.includes('钥匙')) vec = [1, 0, 0];
              else if (text.includes('怀表')) vec = [0.7, 0.7, 0];
              return { index, embedding: vec };
            }),
          });
        },
      },
    );

    const existingStore = {
      obs_1: { vec: [1, 0, 0], textHash: fnv1aHash('青铜钥匙藏在抽屉里') },
    };
    const store = await openAiEmbedder.indexRecords(
      [
        { id: 'obs_1', text: '青铜钥匙藏在抽屉里' }, // unchanged textHash -> skipped!
        { id: 'obs_2', text: '银质怀表停在三点' },
        { id: 'obs_3', text: '今天天气晴朗' },
      ],
      { existingStore },
    );

    assert.equal(openAiCalls.length, 1);
    assert.equal(openAiCalls[0].url, 'https://api.openai.com/v1/embeddings');
    assert.equal(openAiCalls[0].body.dimensions, 3);
    assert.deepEqual(openAiCalls[0].body.input, ['银质怀表停在三点', '今天天气晴朗']);
    assert.deepEqual(store.obs_1.vec, [1, 0, 0]);
    assert.equal(store.obs_2.textHash, fnv1aHash('银质怀表停在三点'));

    const ranked = await openAiEmbedder.searchTopK('寻找青铜钥匙', store, { topK: 2 });
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].id, 'obs_1');
    assert.ok(ranked[0].score > ranked[1].score);
    assert.equal(ranked[1].id, 'obs_2');

    // 2. Gemini provider: :embedContent (single) and :batchEmbedContents (multi) with outputDimensionality
    const geminiCalls = [];
    const geminiEmbedder = createEmbeddingRecall(
      {
        enabled: true,
        provider: 'gemini',
        apiKey: 'gk-embed',
        model: 'gemini-embedding-001',
        dimensions: 4,
      },
      {
        fetchImpl: async (url, init) => {
          const body = JSON.parse(init.body);
          geminiCalls.push({ url, body, headers: init.headers });
          if (url.includes(':batchEmbedContents')) {
            return makeJsonResponse({
              embeddings: body.requests.map((_, idx) => ({
                values: idx === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0],
              })),
            });
          }
          return makeJsonResponse({
            embedding: { values: [0.9, 0.1, 0, 0] },
          });
        },
      },
    );

    const conn = await geminiEmbedder.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.dimensions, 4);
    assert.match(geminiCalls[0].url, /gemini-embedding-001:embedContent/);
    assert.equal(geminiCalls[0].body.outputDimensionality, 4);

    const gemStore = await geminiEmbedder.indexRecords([
      { id: 'g1', text: '第一条记忆' },
      { id: 'g2', text: '第二条记忆' },
    ]);
    assert.match(geminiCalls[1].url, /gemini-embedding-001:batchEmbedContents/);
    assert.equal(geminiCalls[1].body.requests[0].outputDimensionality, 4);
    assert.deepEqual(gemStore.g1.vec, [1, 0, 0, 0]);
    assert.deepEqual(gemStore.g2.vec, [0, 1, 0, 0]);
  });

  it('EmbeddingRecall surfaces visible diagnostics, retries 429 on isBackfill, and throws STRICT_SLOT_HALT in strict mode', async () => {
    const errors = [];
    let attempts = 0;

    // Non-strict 429 fallback
    const embedFallback = createEmbeddingRecall(
      { enabled: true, provider: 'openai', apiKey: 'sk', strictHaltOnError: false },
      {
        backoffBaseMs: 1,
        onError: d => errors.push(d),
        fetchImpl: async () => {
          attempts++;
          return makeJsonResponse('too many requests', { status: 429 });
        },
      },
    );
    const fallbackStore = await embedFallback.indexRecords(
      [{ id: 'r1', text: '内容' }],
      { existingStore: { old_1: { vec: [1, 0], textHash: 'abc' } }, isBackfill: false },
    );
    assert.equal(attempts, 1);
    assert.equal(fallbackStore.fallback, true);
    assert.equal(fallbackStore.error.slot, 'embedding_recall');
    assert.equal(fallbackStore.error.category, 'rate_limit');
    assert.deepEqual(Object.keys(fallbackStore), ['old_1']); // preserves clean enumerable keys
    assert.equal(errors.length, 1);

    // Backfill 429 retry succeeds
    let bfAttempts = 0;
    const embedBackfill = createEmbeddingRecall(
      { enabled: true, provider: 'openai', apiKey: 'sk', strictHaltOnError: true },
      {
        backoffBaseMs: 2,
        fetchImpl: async () => {
          bfAttempts++;
          if (bfAttempts === 1) return makeJsonResponse('slow down', { status: 429 });
          return makeJsonResponse({ data: [{ index: 0, embedding: [0.5, 0.5] }] });
        },
      },
    );
    const bfStore = await embedBackfill.indexRecords([{ id: 'r1', text: '内容' }], { isBackfill: true });
    assert.equal(bfAttempts, 2);
    assert.deepEqual(bfStore.r1.vec, [0.5, 0.5]);

    // Strict mode throws STRICT_SLOT_HALT on auth/network error
    const strictErrors = [];
    const strictEmbedder = createEmbeddingRecall(
      { enabled: true, provider: 'gemini', apiKey: 'bad', strictHaltOnError: true },
      {
        onError: d => strictErrors.push(d),
        fetchImpl: async () => makeJsonResponse({ error: { message: 'API key invalid' } }, { status: 401 }),
      },
    );
    await assert.rejects(
      () => strictEmbedder.searchTopK('查询', { r1: { vec: [1, 0], textHash: 'x' } }),
      err => {
        assert.match(err.message, /STRICT_SLOT_HALT/);
        assert.equal(err.diagnostic.slot, 'embedding_recall');
        assert.equal(err.diagnostic.category, 'auth');
        assert.equal(strictErrors.length, 1);
        return true;
      },
    );
  });
});
