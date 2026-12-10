import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRobustJson,
  assertNotTruncated,
  callSecondaryLLM,
  FOXFOLIO_ENVELOPE_OPEN,
  FOXFOLIO_ENVELOPE_CLOSE,
} from '../src/llm-agents.js';
import {
  runObserverBatch,
  runDialecticReflector,
  buildObserverSystemPrompt,
  buildReflectorSystemPrompt,
  buildEpochCompactorSystemPrompt,
} from '../src/write-agents.js';
import {
  DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
  DEFAULT_RELATION_INFER_PROMPT,
  DEFAULT_TABLE_SEED_PROMPT,
} from '../src/schema-bootstrap.js';
import { buildSubagentSystemPrompt } from '../src/subagent-runner.js';
import {
  createEmptyLedger,
  syncWaterlineWithChat,
  truncateFromFloor,
  upsertCustomTableSchema,
  upsertCustomTableRow,
  mergePeerAliases,
} from '../src/ledger-store.js';
import {
  createStorageAdapter,
  isStructurallyValidLedger,
} from '../src/storage-adapter.js';
import { buildDynamicWorldbookData } from '../src/worldbook-sync.js';

describe('FoxFolio Defensive Programming Suite', () => {
  it('all 7 default system prompts require the <foxfolio_json> project envelope', () => {
    const prompts = [
      buildObserverSystemPrompt(true),
      buildObserverSystemPrompt(false),
      buildReflectorSystemPrompt(),
      buildEpochCompactorSystemPrompt(),
      DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
      DEFAULT_RELATION_INFER_PROMPT,
      DEFAULT_TABLE_SEED_PROMPT,
      buildSubagentSystemPrompt(),
    ];
    for (const p of prompts) {
      assert.ok(p.includes(FOXFOLIO_ENVELOPE_OPEN), 'prompt must include <foxfolio_json>');
      assert.ok(p.includes(FOXFOLIO_ENVELOPE_CLOSE), 'prompt must include </foxfolio_json>');
    }
  });

  it('parseRobustJson extracts <foxfolio_json> cleanly and rejects unclosed tags or truncated JSON', () => {
    const wrapped = `前导说明\n<foxfolio_json>\n{"frame":"present","observations":[{"id":"o1","fact":"测试"}]}\n</foxfolio_json>\n尾部废话`;
    const parsed = parseRobustJson(wrapped, { requireEnvelope: true });
    assert.equal(parsed.frame, 'present');
    assert.equal(parsed.observations[0].fact, '测试');

    // Missing closing </foxfolio_json> -> LLM_OUTPUT_TRUNCATED
    assert.throws(
      () => parseRobustJson('<foxfolio_json>{"frame":"present","observations":[]'),
      /LLM_OUTPUT_TRUNCATED/,
    );

    // Missing envelope when requireEnvelope is true -> LLM_FORMAT_INVALID
    assert.throws(
      () => parseRobustJson('{"frame":"present"}', { requireEnvelope: true }),
      /LLM_FORMAT_INVALID/,
    );

    // Unclosed <think> tag -> LLM_OUTPUT_TRUNCATED
    assert.throws(
      () => parseRobustJson('<think>正在思考中，突然被网关掐断...'),
      /LLM_OUTPUT_TRUNCATED/,
    );

    // Unclosed markdown code fence -> LLM_OUTPUT_TRUNCATED
    assert.throws(
      () => parseRobustJson('```json\n{"frame":"present","observations":[{"id":"o1"}'),
      /LLM_OUTPUT_TRUNCATED/,
    );

    // Mid-object cutoff with an earlier inner `}` must throw LLM_OUTPUT_TRUNCATED (not slice to inner `}`)
    assert.throws(
      () => parseRobustJson('{"a":{"b":1},"c":[1,2'),
      /LLM_OUTPUT_TRUNCATED/,
    );
  });

  it('assertNotTruncated and SSE stream_interrupted refuse premature termination', async () => {
    assert.throws(
      () => assertNotTruncated({ finishReason: 'length', content: '{"ok":true}' }, 'observer'),
      /LLM_OUTPUT_TRUNCATED/,
    );
    assert.throws(
      () => assertNotTruncated({ finishReason: 'stream_interrupted', content: '{"ok":true}' }, 'observer'),
      /LLM_OUTPUT_TRUNCATED/,
    );

    // Simulate an SSE stream that drops mid-generation without [DONE] or finish_reason
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('data: {"choices":[{"delta":{"content":"<foxfolio_json>{\\"ok\\":true}"},"finish_reason":null}]}\n\n'),
    ];
    let idx = 0;
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: k => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      body: {
        getReader() {
          return {
            async read() {
              if (idx < chunks.length) return { done: false, value: chunks[idx++] };
              return { done: true, value: undefined };
            },
          };
        },
      },
    });

    await assert.rejects(
      () =>
        callSecondaryLLM({
          role: 'observer',
          systemPrompt: 'sys',
          userPrompt: 'usr',
          apiConfig: { baseUrl: 'https://mock.local/v1', model: 'test', stream: true, fetchImpl: mockFetch, maxRetries: 0 },
        }),
      /LLM_OUTPUT_TRUNCATED.*stream_interrupted/,
    );
  });

  it('runObserverBatch refuses truncated output & unrecognized root schema without archiving floors', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_def_1', boundChatId: 'chat_def_1' });
    const chat = [
      { name: '主角', is_user: true, mes: '你好，今日天气不错。' },
      { name: '林知夏', is_user: false, mes: '嗯，刚从米铺回来。' },
    ];

    // Case 1: finishReason = 'length' -> error recorded, floor 0 NOT archived
    const resTrunc = await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          content: '<foxfolio_json>{"frame":"present","observations":[{"id":"o1","fact":"未完',
          finishReason: 'length',
        }),
      },
    });
    assert.equal(resTrunc.processedFloors.length, 0);
    assert.equal(resTrunc.errors.length, 1);
    assert.match(resTrunc.errors[0].message, /LLM_OUTPUT_TRUNCATED/);
    assert.equal(ledger.floorIndex[0], undefined);

    // Case 2: Valid JSON but completely wrong schema -> LLM_SCHEMA_INVALID, floor 0 NOT archived
    const resBadSchema = await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          content: '<foxfolio_json>{"hello":"world","status":"ok"}</foxfolio_json>',
          finishReason: 'stop',
        }),
      },
    });
    assert.equal(resBadSchema.processedFloors.length, 0);
    assert.equal(resBadSchema.errors.length, 1);
    assert.match(resBadSchema.errors[0].message, /LLM_SCHEMA_INVALID/);
    assert.equal(ledger.floorIndex[0], undefined);
  });

  it('runDialecticReflector surfaces truncation errors without committing partial state', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_def_refl', boundChatId: 'chat_def_refl' });
    ledger.peers.peer_a = { id: 'peer_a', name: '林知夏', status: 'active', tier: 'core' };
    ledger.observations.push({
      id: 'obs_1',
      sourceFloor: 1,
      fact: '林知夏送来一袋新米',
      knownBy: ['user', 'peer_a'],
      visibility: 'spoken',
      archived: false,
    });

    const reflRes = await runDialecticReflector({
      ledger,
      currentFloor: 1,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          content: '<foxfolio_json>{"peerId":"peer_a","status":"updated"',
          finishReason: 'length',
        }),
      },
    });
    assert.equal(reflRes.ran, false);
    assert.equal(reflRes.errors.length, 1);
    assert.match(reflRes.errors[0].message, /LLM_OUTPUT_TRUNCATED/);
  });

  it('ledger-store blocks prototype pollution, keyless AI rows, NaN floors, and circular alias merges', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_store_def', boundChatId: 'chat_store_def' });

    // Unsafe tableId rejected
    assert.throws(
      () => upsertCustomTableSchema(ledger, { tableId: '__proto__', primaryKey: 'id', columns: [{ key: 'id' }] }),
      /Unsafe custom tableId/,
    );

    // Unsafe column key stripped
    const tbl = upsertCustomTableSchema(ledger, {
      tableId: 'tbl_safe',
      primaryKey: 'peer_id',
      columns: [
        { key: 'peer_id', label: 'ID' },
        { key: '__proto__', label: 'Bad' },
        { key: 'note', label: 'Note' },
      ],
    });
    assert.equal(tbl.schema.columns.some(c => c.key === '__proto__'), false);

    // Keyless AI row rejected
    assert.equal(upsertCustomTableRow(ledger, 'tbl_safe', { note: 'orphan' }, { sourceFloor: 1, fromUser: false }), null);
    assert.equal(upsertCustomTableRow(ledger, 'tbl_safe', { peer_id: '   ', note: 'blank' }, { sourceFloor: 1, fromUser: false }), null);
    assert.equal(ledger.customTables.tbl_safe.rows.length, 0);

    // Prototype pollution key in row ignored
    const payload = JSON.parse('{"peer_id":"p1","note":"ok","__proto__":{"polluted":true}}');
    const inserted = upsertCustomTableRow(ledger, 'tbl_safe', payload, { sourceFloor: 1, fromUser: false });
    assert.ok(inserted);
    assert.equal(({}).polluted, undefined);

    // NaN floor in syncWaterlineWithChat must NOT wipe archived ledger
    ledger.lastArchivedFloor = 3;
    ledger.floorIndex[0] = { status: 'archived', fingerprint: 'fp0' };
    ledger.floorIndex[1] = { status: 'archived', fingerprint: 'fp1' };
    ledger.floorIndex[2] = { status: 'archived', fingerprint: 'fp2' };
    ledger.floorIndex[3] = { status: 'archived', fingerprint: 'fp3' };
    const water = syncWaterlineWithChat(
      ledger,
      [
        { floor: 0, text: 'a' },
        { floor: NaN, text: 'bad' },
        { floor: 1, text: 'b' },
        { floor: 2, text: 'c' },
        { floor: 3, text: 'd' },
        { floor: 4, text: 'e' },
      ],
      { skipLatestFloor: true },
    );
    assert.equal(water.truncated, false);
    assert.equal(ledger.lastArchivedFloor, 3);

    // NaN cutoff in truncateFromFloor is a safe no-op
    const truncRes = truncateFromFloor(ledger, NaN, { mode: 'delete' });
    assert.equal(truncRes.removedCount, 0);
    assert.equal(ledger.lastArchivedFloor, 3);

    // Already-merged peer cannot be re-merged into a cycle
    ledger.peers.p1 = { id: 'p1', name: '甲', status: 'active', aliases: [] };
    ledger.peers.p2 = { id: 'p2', name: '乙', status: 'active', aliases: [] };
    assert.equal(mergePeerAliases(ledger, 'p1', 'p2').merged, true);
    assert.equal(mergePeerAliases(ledger, 'p1', 'p2').merged, false);
    assert.equal(mergePeerAliases(ledger, 'p2', 'p1').merged, false);
  });

  it('storage-adapter rejects corrupted local ledger and falls back to healthy remote', async () => {
    assert.equal(isStructurallyValidLedger({ observations: 'corrupt', schemaVersion: 2 }), false);
    assert.equal(isStructurallyValidLedger({ foo: 'bar' }), false);

    const memIdb = new Map();
    memIdb.set('lg_corrupt', { schemaVersion: 2, ledgerId: 'lg_corrupt', observations: 'NOT_AN_ARRAY' });
    const healthyRemote = createEmptyLedger({ ledgerId: 'lg_corrupt', boundChatId: 'c1' });
    healthyRemote.observations.push({ id: 'o_ok', fact: '远端健康备份' });

    const adapter = createStorageAdapter({
      idb: { get: async k => memIdb.get(k), set: async (k, v) => memIdb.set(k, v) },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(healthyRemote),
      }),
      debounceMs: 0,
    });

    const loaded = await adapter.loadLedger(
      { ledgerId: 'lg_corrupt', fileName: 'arcledger_lg_corrupt.json', boundChatId: 'c1' },
      'c1',
    );
    assert.equal(loaded.status, 'ok');
    assert.equal(loaded.ledger.observations[0].fact, '远端健康备份');

    // saveLedger refuses to overwrite storage with corrupted container
    await assert.rejects(
      () => adapter.saveLedger({ schemaVersion: 2, ledgerId: 'lg_corrupt', observations: 'broken' }),
      /corrupted/i,
    );
  });

  it('worldbook-sync escapes XML attribute characters in character evolution header', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_wb_esc', boundChatId: 'c1' });
    ledger.peers['p_"bad"'] = {
      id: 'p_"bad"',
      name: '林"知夏"<测试>',
      status: 'active',
      tier: 'core',
      aliases: [],
    };
    const built = buildDynamicWorldbookData(ledger, { userName: '主角' });
    const peerEntry = built.entries['1'];
    assert.ok(peerEntry.content.includes('name="林&quot;知夏&quot;&lt;测试&gt;"'));
    assert.ok(peerEntry.content.includes('id="p_&quot;bad&quot;"'));
  });
});
