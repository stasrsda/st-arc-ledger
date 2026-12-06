import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  upsertCustomTableSchema,
  upsertCustomTableRow,
  mergePeerAliases,
} from '../src/ledger-store.js';

import {
  READ_TOOL_DEFINITIONS,
  createReadTools,
} from '../src/read-tools.js';

function buildFixture() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_test', boundChatId: 'chat_1' });

  // Custom table schema + rows
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_clues',
    name: '线索追踪表',
    description: '记录关键案件线索与真伪状态',
    primaryKey: 'clueId',
    columns: [
      { key: 'clueId', label: '编号', type: 'string', required: true },
      { key: 'title', label: '线索', type: 'string', required: true },
      { key: 'holder', label: '持有者', type: 'string' },
      { key: 'verified', label: '已核实', type: 'boolean' },
    ],
  });
  upsertCustomTableRow(
    ledger,
    'tbl_clues',
    { clueId: 'c_hairpin', title: '断成两截的银簪', holder: 'peer_lin', verified: true },
    { sourceFloor: 2 },
  );
  upsertCustomTableRow(
    ledger,
    'tbl_clues',
    { clueId: 'c_letter', title: '没有署名的密信', holder: 'peer_shen', verified: false },
    { sourceFloor: 5 },
  );

  // Floor 1: peer_lin & peer_shen appear, present event + flashback
  applyObserverDelta(
    ledger,
    1,
    {
      peerSignals: [
        {
          id: 'peer_lin',
          name: '林晚',
          aliases: ['林姑娘'],
          tier: 'core',
          status: 'active',
          summary: '茶楼老板娘，精通古玩鉴赏',
          currentMindset: '表面平静，实则警惕',
        },
        {
          id: 'peer_shen',
          name: '沈砚',
          aliases: ['沈先生'],
          tier: 'recurring',
          status: 'active',
          summary: '旧书铺掌柜',
        },
      ],
      observations: [
        {
          id: 'obs_1',
          category: 'event',
          frame: 'present',
          visibility: 'spoken',
          knownBy: ['user', 'peer_lin'],
          fact: '林晚在雨夜把银簪收进檀木匣中。',
          verifiedQuotes: [{ speaker: 'peer_lin', text: '这支银簪不能让外人看见。', floor: 1 }],
          priority: 'high',
        },
        {
          id: 'obs_2',
          category: 'dialogue',
          frame: 'flashback',
          visibility: 'internal',
          knownBy: ['peer_shen'],
          fact: '三年前沈砚曾在码头见过同一枚银簪。',
        },
      ],
      threads: [
        {
          id: 'th_hairpin',
          type: 'plot_mystery',
          title: '银簪的来历',
          detail: '银簪背后的刻字指向十年前失火的钟表行。',
          involvedPeers: ['peer_lin', 'peer_shen'],
          knownBy: ['user', 'peer_lin'],
          triggerCues: ['银簪', '钟表行'],
          status: 'open',
        },
      ],
      relations: [
        {
          id: 'rel_lin_user',
          fromId: 'peer_lin',
          toId: 'user',
          label: '试探合作',
          surfaceAttitude: '客气疏离',
          innerAttitude: '暗中观察来意',
          openKnots: [{ id: 'knot_1', desc: '怀疑对方知道钟表行旧案', intensity: 'high', status: 'open' }],
        },
        {
          id: 'rel_shen_lin',
          fromId: 'peer_shen',
          toId: 'peer_lin',
          label: '旧识',
          surfaceAttitude: '默契避嫌',
        },
      ],
    },
    { floorFingerprint: 'floor1' },
  );

  // Reflector folds obs_1 into Epoch 1 (marking obs_1 archived) and makes peer_shen dormant
  applyReflectorUpdate(
    ledger,
    {
      epoch: {
        id: 'ep_1',
        title: '雨夜初遇',
        startFloor: 0,
        endFloor: 2,
        summary: '林晚收起银簪，茶楼风波初起。',
        keyTurns: ['银簪现身'],
        consequences: ['沈砚退居幕后'],
        foldedObservationIds: ['obs_1'],
      },
      peerReflections: [
        { peerId: 'peer_shen', peerStatus: 'dormant', summary: '暂离京城避风头' },
      ],
    },
    { currentFloor: 3 },
  );

  // Floor 4: active observation with peer_lin
  applyObserverDelta(
    ledger,
    4,
    {
      observations: [
        {
          id: 'obs_3',
          category: 'observation',
          frame: 'present',
          visibility: 'witnessed',
          knownBy: ['user', 'peer_lin'],
          fact: '柜台抽屉里多了一张车票存根。',
        },
      ],
    },
    { floorFingerprint: 'floor4' },
  );

  ledger.mvuMirror = {
    detected: true,
    trackedKeys: ['player.silver', 'lin.trust'],
    latestValues: { 'player.silver': 120, 'lin.trust': 45 },
    recentDeltas: [{ key: 'lin.trust', from: 30, to: 45, floor: 4 }],
  };

  const chat = Array.from({ length: 10 }, (_, idx) => ({
    name: idx % 2 === 0 ? 'User' : '林晚',
    is_user: idx % 2 === 0,
    is_system: false,
    mes: idx === 1
      ? '<think>先试探对方的底细。</think>\n她把茶杯轻轻推了过来。'
      : `第 ${idx} 楼对话内容：夜雨敲窗，灯影摇晃。`,
  }));

  return { ledger, chat };
}

describe('read-tools (Unified 4 Read-Only Tools Core)', () => {
  it('READ_TOOL_DEFINITIONS exports all 4 tool names in exact order with valid JSON schemas', () => {
    assert.ok(Array.isArray(READ_TOOL_DEFINITIONS));
    assert.equal(READ_TOOL_DEFINITIONS.length, 4);
    assert.deepEqual(
      READ_TOOL_DEFINITIONS.map(d => d.function.name),
      [
        'list_memory_index',
        'search_ledger',
        'read_raw_floors',
        'inspect_entities_and_tables',
      ],
    );

    for (const def of READ_TOOL_DEFINITIONS) {
      assert.equal(def.type, 'function');
      assert.equal(typeof def.function.description, 'string');
      assert.ok(def.function.description.length > 0);
      assert.equal(def.function.parameters.type, 'object');
      assert.equal(typeof def.function.parameters.properties, 'object');
    }
  });

  it('list_memory_index lists epochs, dormant peers, custom table schemas, and relation count', async () => {
    const { ledger, chat } = buildFixture();
    const { executeTool } = createReadTools({ ledger, chat });

    const res = JSON.parse(await executeTool('list_memory_index', {}));

    assert.equal(res.relationCount, 2);
    assert.equal(res.epochs.length, 1);
    assert.equal(res.epochs[0].id, 'ep_1');
    assert.equal(res.epochs[0].title, '雨夜初遇');

    assert.equal(res.dormantPeers.length, 1);
    assert.equal(res.dormantPeers[0].id, 'peer_shen');
    assert.equal(res.dormantPeers[0].name, '沈砚');
    assert.equal(res.dormantPeers[0].status, 'dormant');

    assert.equal(res.customTableSchemas.length, 1);
    assert.equal(res.customTableSchemas[0].tableId, 'tbl_clues');
    assert.equal(res.customTableSchemas[0].rowCount, 2);
    assert.equal(res.customTableSchemas[0].primaryKey, 'clueId');
  });

  it('search_ledger finds archived observation only when includeArchived: true, filters by peerId/category/frame, and merges embeddingRecall hits', async () => {
    const { ledger, chat } = buildFixture();
    ledger.embeddingIndex = {
      obs_3: [0.1, 0.9],
      th_hairpin: [0.8, 0.2],
    };

    const embeddingCalls = [];
    const embeddingRecall = {
      isEnabled: () => true,
      async searchTopK(queryText, vectorStore, { topK }) {
        embeddingCalls.push({ queryText, vectorStore, topK });
        return [
          { id: 'obs_3', score: 0.92 },
          { id: 'th_hairpin', score: 0.78 },
        ];
      },
    };

    const { executeTool } = createReadTools({ ledger, chat, embeddingRecall });

    // Default includeArchived: false must exclude archived obs_1
    const activeOnly = JSON.parse(await executeTool('search_ledger', { query: '银簪' }));
    assert.equal(activeOnly.usedEmbeddingRecall, true);
    assert.equal(embeddingCalls.length, 1);
    assert.ok(!activeOnly.hits.some(h => h.id === 'obs_1'));
    assert.ok(activeOnly.hits.some(h => h.id === 'th_hairpin'));
    assert.ok(activeOnly.hits.some(h => h.id === 'tbl_clues::c_hairpin'));
    // Pure semantic hit obs_3 should also be merged
    assert.ok(activeOnly.hits.some(h => h.id === 'obs_3'));

    // includeArchived: true finds archived obs_1
    const withArchived = JSON.parse(
      await executeTool('search_ledger', { query: '银簪', includeArchived: true }),
    );
    assert.ok(withArchived.hits.some(h => h.id === 'obs_1' && h.archived === true));

    // Filter by peerId + category + frame
    const filtered = JSON.parse(
      await executeTool('search_ledger', {
        query: '银簪',
        includeArchived: true,
        peerId: 'peer_shen',
        category: 'dialogue',
        frame: 'flashback',
      }),
    );
    assert.deepEqual(
      filtered.hits.map(h => h.id),
      ['obs_2'],
    );
  });

  it('search_ledger integrates optional decisionRouter.rerankArchived without mutating ledger', async () => {
    const { ledger, chat } = buildFixture();
    const rerankCalls = [];
    const decisionRouter = {
      isEnabled: () => true,
      async rerankArchived({ queryText, candidates }) {
        rerankCalls.push({ queryText, count: candidates.length });
        const ids = candidates.map(c => c.id).reverse();
        return { rankedIds: ids };
      },
    };

    const { executeTool } = createReadTools({ ledger, chat, decisionRouter });
    const res = JSON.parse(
      await executeTool('search_ledger', { query: '银簪', includeArchived: true }),
    );

    assert.equal(rerankCalls.length, 1);
    assert.equal(res.usedDecisionRerank, true);
    assert.ok(res.hits.length >= 2);
  });

  it('read_raw_floors enforces max 6 floors (truncatedToMaxFloors: true), cleans <think> by default, preserves raw <think> when cleaned: false, and caps 12000 chars', async () => {
    const { ledger, chat } = buildFixture();
    const { executeTool } = createReadTools({ ledger, chat });

    // Request 9 floors (0..8) -> hard-clamped to 6 floors (0..5)
    const cleanedRes = JSON.parse(
      await executeTool('read_raw_floors', { startFloor: 0, endFloor: 8 }),
    );
    assert.equal(cleanedRes.cleaned, true);
    assert.equal(cleanedRes.truncatedToMaxFloors, true);
    assert.equal(cleanedRes.floors.length, 6);
    assert.equal(cleanedRes.endFloor, 5);
    assert.ok(!cleanedRes.floors[1].text.includes('<think>'));
    assert.ok(cleanedRes.floors[1].text.includes('她把茶杯轻轻推了过来。'));

    // Raw mode preserves <think>
    const rawRes = JSON.parse(
      await executeTool('read_raw_floors', { startFloor: 1, endFloor: 2, cleaned: false }),
    );
    assert.equal(rawRes.cleaned, false);
    assert.equal(rawRes.truncatedToMaxFloors, false);
    assert.equal(rawRes.floors.length, 2);
    assert.ok(rawRes.floors[0].text.includes('<think>先试探对方的底细。</think>'));

    // 12000-char total text cap
    const longChat = [
      { name: 'A', is_user: false, mes: 'x'.repeat(7000) },
      { name: 'B', is_user: true, mes: 'y'.repeat(7000) },
    ];
    const longTools = createReadTools({ ledger, chat: longChat });
    const cappedRes = JSON.parse(
      await longTools.executeTool('read_raw_floors', { startFloor: 0, endFloor: 1, cleaned: false }),
    );
    assert.equal(cappedRes.truncatedToMaxChars, true);
    assert.equal(cappedRes.totalChars, 12000);
    assert.equal(cappedRes.floors[0].text.length + cappedRes.floors[1].text.length, 12000);
  });

  it('inspect_entities_and_tables returns full peer profile (including dormant), directed relations, table rows, and mvuMirror when includeMvu: true', async () => {
    const { ledger, chat } = buildFixture();
    // Also add a merged alias peer to verify canonical redirect
    applyObserverDelta(ledger, 5, {
      peerSignals: [{ id: 'peer_shen_alias', name: '沈先生分身', tier: 'transient' }],
    });
    mergePeerAliases(ledger, 'peer_shen_alias', 'peer_shen');

    const { executeTool } = createReadTools({ ledger, chat });

    const res = JSON.parse(
      await executeTool('inspect_entities_and_tables', {
        peerIds: ['peer_shen_alias'],
        tableIds: ['tbl_clues'],
        includeMvu: true,
      }),
    );

    assert.equal(res.peers.length, 1);
    assert.equal(res.peers[0].id, 'peer_shen');
    assert.equal(res.peers[0].status, 'dormant');
    assert.equal(res.peers[0].summary, '暂离京城避风头');

    assert.equal(res.relations.length, 1);
    assert.equal(res.relations[0].id, 'rel_shen_lin');

    assert.equal(res.tables.tbl_clues.rows.length, 2);
    assert.equal(res.tables.tbl_clues.rows[0].clueId, 'c_hairpin');

    assert.equal(res.mvuMirror.detected, true);
    assert.equal(res.mvuMirror.latestValues['lin.trust'], 45);

    // Without includeMvu: true, mvuMirror is omitted
    const noMvuRes = JSON.parse(
      await executeTool('inspect_entities_and_tables', {
        peerIds: ['peer_lin'],
      }),
    );
    assert.equal(noMvuRes.mvuMirror, undefined);
  });

  it('emits onToolCall trace records for every invocation, handles unknown tools gracefully, and never mutates ledger/chat', async () => {
    const { ledger, chat } = buildFixture();
    const beforeSnapshot = JSON.stringify({ ledger, chat });
    const traces = [];

    const { executeTool } = createReadTools({
      ledger,
      chat,
      onToolCall: trace => traces.push(trace),
    });

    await executeTool('list_memory_index', {});
    await executeTool('search_ledger', { query: '银簪' });
    const unknownRes = JSON.parse(await executeTool('nonexistent_tool', { foo: 'bar' }));

    assert.equal(typeof unknownRes.error, 'string');
    assert.ok(unknownRes.error.includes('nonexistent_tool'));

    assert.equal(traces.length, 3);
    assert.equal(traces[0].tool, 'list_memory_index');
    assert.equal(traces[1].tool, 'search_ledger');
    assert.deepEqual(traces[1].args, { query: '银簪' });
    assert.equal(traces[2].tool, 'nonexistent_tool');
    for (const tr of traces) {
      assert.equal(typeof tr.durationMs, 'number');
      assert.ok(tr.durationMs >= 0);
      assert.equal(typeof tr.resultSummary, 'object');
    }

    assert.equal(JSON.stringify({ ledger, chat }), beforeSnapshot);
  });

  it('handles JSON string args, invalid JSON args, empty embeddingIndex guard, failing hooks, and nativeRegex forwarding', async () => {
    const { ledger, chat } = buildFixture();

    // Empty embeddingIndex should NOT call embeddingRecall.searchTopK
    let searchTopKCalled = false;
    const disabledByEmptyIndex = {
      isEnabled: () => true,
      async searchTopK() {
        searchTopKCalled = true;
        return [];
      },
    };
    const failingRouter = {
      isEnabled: () => true,
      async rerankArchived() {
        throw new Error('router timeout');
      },
    };
    const nativeCalls = [];
    const nativeRegex = {
      regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
      getRegexedString(raw, placement, opts) {
        nativeCalls.push({ placement, opts });
        return raw.replace(/夜雨敲窗，/g, '');
      },
    };

    const { executeTool } = createReadTools({
      ledger,
      chat,
      nativeRegex,
      embeddingRecall: disabledByEmptyIndex,
      decisionRouter: failingRouter,
    });

    // JSON string args + graceful router failure
    const searchRes = JSON.parse(
      await executeTool('search_ledger', JSON.stringify({ query: '银簪', includeArchived: true })),
    );
    assert.equal(searchTopKCalled, false);
    assert.equal(searchRes.usedEmbeddingRecall, false);
    assert.equal(searchRes.usedDecisionRerank, false);
    assert.ok(searchRes.hits.length >= 1);

    // Invalid JSON string args returns { error } without throwing
    const badArgsRes = JSON.parse(await executeTool('search_ledger', '{broken-json'));
    assert.equal(typeof badArgsRes.error, 'string');

    // nativeRegex forwarded in read_raw_floors when cleaned: true
    const floorRes = JSON.parse(await executeTool('read_raw_floors', { startFloor: 2, endFloor: 2 }));
    assert.equal(nativeCalls.length, 1);
    assert.ok(!floorRes.floors[0].text.includes('夜雨敲窗，'));
  });
});
