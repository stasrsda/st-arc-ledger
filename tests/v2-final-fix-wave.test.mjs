import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanFloorText } from '../src/regex-cleaner.js';
import { createEmbeddingRecall } from '../src/embedding-recall.js';
import { createReadTools } from '../src/read-tools.js';
import { compileDynamicInjection, compileStaticPrefixSnapshot } from '../src/compiler.js';
import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { runObserverBatch, runDialecticReflector } from '../src/write-agents.js';
import { createArcLedgerController } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

function makeMockCtx(overrides = {}) {
  const prompts = new Map();
  const registeredTools = new Map();
  return {
    chatId: 'chat_fix_wave',
    characterId: 0,
    name2: '苏清寒',
    characters: [{
      name: '苏清寒',
      description: '清冷剑修',
      data: {
        character_book: {
          entries: [{ uid: 1, comment: '宗门设定', content: '青云宗分九重境' }],
        },
      },
    }],
    chat: [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['别靠太近，各走各的路。'], mes: '别靠太近，各走各的路。' },
      { name: 'User', is_user: true, swipe_id: 0, swipes: ['雨太大了，先避雨。'], mes: '雨太大了，先避雨。' },
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['等雨停了，我陪你去东海看一次日出。'], mes: '等雨停了，我陪你去东海看一次日出。' },
      { name: 'User', is_user: true, swipe_id: 0, swipes: ['好，一言为定。'], mes: '好，一言为定。' },
    ],
    chatMetadata: {},
    extensionSettings: {},
    saveSettingsDebounced() {},
    saveMetadata() {},
    saveMetadataDebounced() {},
    setExtensionPrompt(key, text, pos, depth) {
      prompts.set(key, { text, pos, depth });
    },
    isToolCallingSupported() {
      return true;
    },
    registerFunctionTool(def) {
      registeredTools.set(def.name, def);
    },
    unregisterFunctionTool(name) {
      registeredTools.delete(name);
    },
    _prompts: prompts,
    _registeredTools: registeredTools,
    ...overrides,
  };
}

describe('Final Fix Wave — Whole-Branch Review Remediation (#1-#16)', () => {
  it('#1, #4, #6, #9, #14, #16: index.js UI bindings and demo.html use v2 fields, locked:true, dormant/deceased sections, dream/ooc frames, provider selects, and column controls', () => {
    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    const demoSrc = fs.readFileSync(path.join(repoRoot, 'demo.html'), 'utf8');

    // #1: No dead M0 surfaceMask / coreDesire in index.js or demo.html
    assert.equal(indexSrc.includes('surfaceMask'), false, 'index.js should not reference dead surfaceMask');
    assert.equal(indexSrc.includes('coreDesire'), false, 'index.js should not reference dead coreDesire');
    assert.equal(demoSrc.includes('surfaceMask'), false, 'demo.html should not reference dead surfaceMask');
    assert.equal(demoSrc.includes('coreDesire'), false, 'demo.html should not reference dead coreDesire');

    // #4: demo.html uses peerSignals and worldUpdates.sceneState
    assert.equal(demoSrc.includes('peerSignals:'), true, 'demo.html should pass peerSignals to applyObserverDelta');
    assert.equal(demoSrc.includes('worldUpdates:'), true, 'demo.html should pass worldUpdates to applyObserverDelta');

    // #3: Tab 1 provider selects for decision router & embedding recall
    assert.equal(indexSrc.includes('arc-dr-provider'), true, 'Tab 1 should have Decision Router provider select');
    assert.equal(indexSrc.includes('arc-emb-provider'), true, 'Tab 1 should have Embedding Recall provider select');

    // #6: Tab 3 separates dormant/deceased status from tier and restricts tier select
    assert.equal(indexSrc.includes("['core', 'recurring', 'transient', 'dormant']"), false, 'Tab 3 tier list should not include dormant');
    assert.equal(indexSrc.includes('deceased'), true, 'Tab 3 should render deceased status badge/section');

    // #9: Tab 2 frame filter has dream and ooc instead of rumor
    assert.equal(indexSrc.includes('value="rumor"'), false, 'Tab 2 frame filter should not contain rumor');
    assert.equal(indexSrc.includes('value="dream"'), true, 'Tab 2 frame filter should contain dream');
    assert.equal(indexSrc.includes('value="ooc"'), true, 'Tab 2 frame filter should contain ooc');

    // #14: setEntityFieldLock uses { locked: true }, never { lock: true }
    assert.equal(indexSrc.includes('{ lock: true }'), false, 'index.js must pass { locked: true } to setEntityFieldLock');
    assert.equal(indexSrc.includes('{ locked: true }'), true, 'index.js should pass { locked: true } to setEntityFieldLock');

    // #16: Tab 5 custom tables have add-column and remove-column UI controls
    assert.equal(indexSrc.includes('arc-tbl-add-col'), true, 'Tab 5 should have add-column button');
    assert.equal(indexSrc.includes('arc-tbl-del-col'), true, 'Tab 5 should have remove-column button');
  });

  it('#2: regex-cleaner accepts both customStripPatterns and legacy customPatterns, and index.js passes customStripPatterns', () => {
    const res1 = cleanFloorText('hello [OOC: drop me] world', {
      customStripPatterns: ['\\[OOC:[^\\]]*\\]'],
    });
    assert.equal(res1.text, 'hello  world');

    const res2 = cleanFloorText('hello [OOC: drop me] world', {
      customPatterns: ['\\[OOC:[^\\]]*\\]'],
    });
    assert.equal(res2.text, 'hello  world');

    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    assert.equal(indexSrc.includes('customStripPatterns:'), true, 'buildCleanerOptions should pass customStripPatterns');
    assert.equal(indexSrc.includes('customPatterns:'), false, 'buildCleanerOptions should not pass customPatterns');
  });

  it('#3 & #17: EmbeddingRecall defaults to text-embedding-3-small for OpenAI when model is omitted/empty, and runtime indexing populates ledger.embeddingIndex', async () => {
    let seenModel = null;
    const emb = createEmbeddingRecall(
      {
        enabled: true,
        provider: 'openai',
        apiKey: 'test-key',
        model: '',
      },
      {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          seenModel = body.model;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
            }),
          };
        },
      },
    );
    const store = await emb.indexRecords([{ id: 'obs_1', text: '测试文本' }]);
    assert.equal(seenModel, 'text-embedding-3-small');
    assert.ok(store.obs_1 && Array.isArray(store.obs_1.vec));

    // Runtime indexing inside runBackfill
    const ctx = makeMockCtx();
    let embedCalls = 0;
    const ctrl = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/embeddings')) {
          embedCalls++;
          const body = JSON.parse(init.body);
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          return jsonRes({
            data: inputs.map((_, i) => ({ index: i, embedding: [0.5, 0.5, 0.1] })),
          });
        }
        return jsonRes({
          choices: [{
            message: {
              content: JSON.stringify({
                floors: [
                  { floor: 0, frame: 'present', observations: [{ id: 'obs_b0', category: 'event', fact: '荒山避雨初遇', knownBy: ['user'] }] },
                  { floor: 1, frame: 'present', observations: [{ id: 'obs_b1', category: 'event', fact: '雨势渐大', knownBy: ['user'] }] },
                  { floor: 2, frame: 'present', observations: [{ id: 'obs_b2', category: 'promise', fact: '约定东海看日出', knownBy: ['user'] }] },
                ],
              }),
            },
          }],
        });
      },
    });
    await ctrl.onChatChanged();
    ctrl.updateSettings({
      apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm' },
      embeddingRecallConfig: { enabled: true, provider: 'openai', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: '' },
    });
    const bf = await ctrl.runBackfill({ batchSize: 5 });
    assert.equal(bf.processedFloors.length, 3);
    assert.ok(embedCalls >= 1, 'runBackfill should invoke embeddingRecall.indexRecords');
    const ledger = ctrl.getActiveLedger();
    assert.ok(ledger.embeddingIndex && ledger.embeddingIndex.obs_b0, 'ledger.embeddingIndex should contain indexed observation');
    assert.equal(ctrl.getRuntimeStatus().pendingFloors.length, 0, 'pendingFloors should be cleared after backfill');
  });

  it('#5: runBackfill triggers Reflector every reflectorInterval floors, refreshes pendingFloors, and guards live interceptor during backfill', async () => {
    const ctx = makeMockCtx();
    let reflectorCalls = 0;
    const ctrl = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const sys = body.messages?.[0]?.content || '';
        if (sys.includes('Dialectic Reflector') || sys.includes('no_new_anomaly')) {
          reflectorCalls++;
          return jsonRes({
            choices: [{ message: { content: JSON.stringify({ status: 'no_new_anomaly', peerId: 'peer_su' }) } }],
          });
        }
        return jsonRes({
          choices: [{
            message: {
              content: JSON.stringify({
                floors: [
                  { floor: 0, frame: 'present', peerSignals: [{ id: 'peer_su', name: '苏清寒', tier: 'core' }], observations: [{ id: 'obs_r0', category: 'event', fact: '避雨', knownBy: ['peer_su', 'user'] }] },
                  { floor: 1, frame: 'present', observations: [{ id: 'obs_r1', category: 'event', fact: '交谈', knownBy: ['peer_su', 'user'] }] },
                  { floor: 2, frame: 'present', observations: [{ id: 'obs_r2', category: 'promise', fact: '约定', knownBy: ['peer_su', 'user'] }] },
                ],
              }),
            },
          }],
        });
      },
    });
    await ctrl.onChatChanged();
    ctrl.updateSettings({
      reflectorInterval: 2,
      apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm' },
    });
    await ctrl.runBackfill({ batchSize: 3 });
    assert.ok(reflectorCalls >= 1, 'runBackfill should invoke Reflector when reflectorInterval is reached');
    assert.equal(ctrl.getRuntimeStatus().pendingFloors.length, 0);

    // triggerTruncateRefill should recompute pendingFloors against current chat
    await ctrl.triggerTruncateRefill(1);
    assert.deepEqual(ctrl.getRuntimeStatus().pendingFloors, [1, 2]);
  });

  it('#7: MVU nested keys flatten, settings.mvuDedup disables dedup, Tab 5 formats delta objects, and character_book.entries fallback works', async () => {
    const ctx = makeMockCtx({
      chatMetadata: {
        variables: {
          stat_data: {
            player: { hp: 100, gold: 50 },
            affection: 30,
          },
        },
      },
    });
    const ctrl = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
    });
    await ctrl.onChatChanged();
    await ctrl.onGenerateInterceptor(ctx.chat, 4096, () => {}, 'normal');

    const ledger = ctrl.getActiveLedger();
    assert.ok(ledger.mvuMirror.trackedKeys.includes('player.hp'), 'nested MVU key player.hp should be flattened into trackedKeys');
    assert.ok(ledger.mvuMirror.trackedKeys.includes('player.gold'), 'nested MVU key player.gold should be flattened into trackedKeys');
    assert.ok(ledger.mvuMirror.trackedKeys.includes('affection'));

    // Test mvuDedup: false in compiler
    ledger.customTables.stats = {
      schema: {
        tableId: 'stats',
        name: '属性表',
        primaryKey: 'name',
        columns: [
          { key: 'name', label: '角色' },
          { key: 'hp', label: '生命' },
        ],
      },
      rows: [{ name: '主角', hp: '100' }],
    };
    const withDedup = compileStaticPrefixSnapshot(ledger, { mvuDedup: true });
    const withoutDedup = compileStaticPrefixSnapshot(ledger, { mvuDedup: false });
    assert.equal(withDedup.text.includes('生命:100'), false, 'mvuDedup:true should omit hp column');
    assert.equal(withoutDedup.text.includes('生命:100'), true, 'mvuDedup:false should include hp column');

    // Tab 5 delta display should not call raw .join() on delta objects
    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    assert.equal(indexSrc.includes('d?.formatted'), true, 'Tab 5 should format MVU delta objects via d?.formatted');

    // character_book.entries fallback in runCardSchemaBootstrap
    let capturedPrompt = '';
    const ctrl2 = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
      fetchImpl: async (_url, init) => {
        capturedPrompt = init.body;
        return jsonRes({
          choices: [{ message: { content: JSON.stringify({ tables: [], disabledBuiltins: [], reasoning: 'ok' }) } }],
        });
      },
    });
    await ctrl2.onChatChanged();
    ctrl2.updateSettings({
      apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm' },
    });
    await ctrl2.runCardSchemaBootstrap({ userRequest: '建表' });
    assert.equal(capturedPrompt.includes('青云宗分九重境'), true, 'runCardSchemaBootstrap should fall back to character_book.entries');
  });

  it('#8: Mode 1 mutates habit cooldown on normal turn, Mode 2 renders item.quote & quoteFloor, Mode 3 records tool trace', async () => {
    // Mode 2 quote rendering
    const dyn = compileDynamicInjection({
      ledger: createEmptyLedger(),
      latestUserText: '密信',
      currentChatLength: 5,
      mode: 'hybrid_subagent',
      subagentBriefing: {
        items: [{
          title: '火漆密信',
          content: '袖中滑落半封密信',
          quote: '别碰那封信。',
          quoteFloor: 2,
          epistemicWarning: '⚠️ 仅[苏清寒]知晓',
        }],
      },
    });
    assert.equal(dyn.text.includes('别碰那封信。'), true, 'Mode 2 briefing should render item.quote');
    assert.equal(dyn.text.includes('[F2]'), true, 'Mode 2 briefing should render [F<quoteFloor>]');

    // Mode 1 habit cooldown mutation on normal turn
    const ctx = makeMockCtx();
    const ctrl = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
    });
    await ctrl.onChatChanged();
    ctrl.updateSettings({ readMode: 'pure_wide_prefix' });
    const ledger = ctrl.getActiveLedger();
    ledger.relations = [{
      id: 'rel_su_user',
      fromId: 'peer_su',
      toId: 'user',
      label: '同行',
      sharedHabits: [{
        id: 'hab_1',
        cue: '一言为定',
        behavior: '下意识按住剑柄',
        evidenceFloors: [0, 2],
        cooldownFloors: 3,
        lastTriggeredFloor: -10,
      }],
    }];
    await ctrl.onGenerateInterceptor(ctx.chat, 4096, () => {}, 'normal');
    assert.equal(ledger.relations[0].sharedHabits[0].lastTriggeredFloor, 3, 'Mode 1 normal turn should mutate habit lastTriggeredFloor');

    // Mode 3 native tool call appears in Tab 6 trace log
    ctrl.updateSettings({ readMode: 'native_main_tools' });
    const toolDef = ctx._registeredTools.get('arc_list_memory_index');
    assert.ok(toolDef, 'Mode 3 should register arc_list_memory_index immediately on updateSettings (#15)');
    await toolDef.action({});
    const traces = ctrl.getTraceLog();
    assert.ok(traces.some(t => t.kind === 'native_tool_call' && t.tool === 'list_memory_index'), 'Mode 3 tool call should be recorded in trace log');
  });

  it('#9 & #15: updateSettings invalidates staticPrefixSnapshot on budget/mvuDedup/recentWindow changes and syncs Mode 3 tools; onChatChanged guards against overlapping loads', async () => {
    const ctx = makeMockCtx();
    const ctrl = createArcLedgerController({
      getContext: () => ctx,
      storageOptions: { enableIndexedDB: false },
    });
    await ctrl.onChatChanged();
    const ledger = ctrl.getActiveLedger();
    ledger.staticPrefixSnapshot = { text: 'cached', checkpointFloor: 0, tokenEstimate: 5, reusedTurns: 1 };

    ctrl.updateSettings({ budgetPreset: 'light' });
    assert.equal(ledger.staticPrefixSnapshot, null, 'budgetPreset change should invalidate staticPrefixSnapshot');

    ledger.staticPrefixSnapshot = { text: 'cached2', checkpointFloor: 0, tokenEstimate: 5, reusedTurns: 1 };
    ctrl.updateSettings({ mvuDedup: false });
    assert.equal(ledger.staticPrefixSnapshot, null, 'mvuDedup change should invalidate staticPrefixSnapshot');

    ledger.staticPrefixSnapshot = { text: 'cached3', checkpointFloor: 0, tokenEstimate: 5, reusedTurns: 1 };
    ctrl.updateSettings({ recentWindow: 8 });
    assert.equal(ledger.staticPrefixSnapshot, null, 'recentWindow change should invalidate staticPrefixSnapshot');

    // #15: updateSettings immediately unregisters Mode 3 tools when switching away
    ctrl.updateSettings({ readMode: 'native_main_tools' });
    assert.ok(ctx._registeredTools.size > 0);
    ctrl.updateSettings({ readMode: 'pure_wide_prefix' });
    assert.equal(ctx._registeredTools.size, 0, 'switching readMode away from native_main_tools should immediately unregister tools');

    // #9: overlapping onChatChanged should not let slower earlier load overwrite newer chat
    let resolveFirstLoad;
    const firstLoadPromise = new Promise(r => { resolveFirstLoad = r; });
    let loadCount = 0;
    const slowCtx = makeMockCtx({
      chatId: 'chat_A',
      chatMetadata: { arc_ledger_ref: { ledgerId: 'ldg_A', chatId: 'chat_A', version: 2 } },
    });
    const ctrlOverlap = createArcLedgerController({
      getContext: () => slowCtx,
      storageOptions: { enableIndexedDB: false },
    });
    const origLoad = ctrlOverlap.storageAdapter.loadLedger;
    ctrlOverlap.storageAdapter.loadLedger = async (ref, chatId) => {
      loadCount++;
      if (loadCount === 1) {
        await firstLoadPromise;
        return { status: 'ok', ledger: createEmptyLedger({ ledgerId: 'ldg_A', boundChatId: 'chat_A' }) };
      }
      return { status: 'ok', ledger: createEmptyLedger({ ledgerId: 'ldg_B', boundChatId: 'chat_B' }) };
    };

    const p1 = ctrlOverlap.onChatChanged();
    await new Promise(r => setImmediate(r));
    slowCtx.chatId = 'chat_B';
    slowCtx.chatMetadata = { arc_ledger_ref: { ledgerId: 'ldg_B', chatId: 'chat_B', version: 2 } };
    const p2 = ctrlOverlap.onChatChanged();
    await p2;
    resolveFirstLoad();
    await p1;
    assert.equal(ctrlOverlap.getActiveLedger().ledgerId, 'ldg_B', 'slower earlier onChatChanged must not overwrite newer chat ledger');
    ctrlOverlap.storageAdapter.loadLedger = origLoad;
  });

  it('#10: read-tools re-throws STRICT_SLOT_HALT instead of swallowing it', async () => {
    const ledger = createEmptyLedger();
    ledger.observations.push({
      id: 'obs_1',
      sourceFloor: 0,
      category: 'event',
      frame: 'present',
      fact: '密信线索',
      knownBy: ['user'],
    });
    ledger.embeddingIndex = { obs_1: { vec: [1, 0], textHash: 'h1' } };

    const haltErr = Object.assign(new Error('STRICT_SLOT_HALT: [embedding_recall] HTTP 429'), {
      code: 'STRICT_SLOT_HALT',
    });

    const toolsEmb = createReadTools({
      ledger,
      embeddingRecall: {
        isEnabled: () => true,
        searchTopK: async () => { throw haltErr; },
      },
    });
    await assert.rejects(
      () => toolsEmb.executeTool('search_ledger', { query: '密信' }),
      /STRICT_SLOT_HALT/,
    );

    const toolsRouter = createReadTools({
      ledger,
      decisionRouter: {
        isEnabled: () => true,
        rerankArchived: async () => { throw Object.assign(new Error('STRICT_SLOT_HALT: [decision_router] HTTP 429'), { code: 'STRICT_SLOT_HALT' }); },
      },
    });
    await assert.rejects(
      () => toolsRouter.executeTool('search_ledger', { query: '密信' }),
      /STRICT_SLOT_HALT/,
    );
  });

  it('#11: Observer verifies plain non-ref string entries in obs.quotes', async () => {
    const ledger = createEmptyLedger();
    const chat = [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['别靠太近，各走各的路。'] },
    ];
    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig: {
        channel: 'direct',
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: async () => jsonRes({
          choices: [{
            message: {
              content: JSON.stringify({
                frame: 'present',
                observations: [{
                  id: 'obs_q1',
                  category: 'event',
                  fact: '苏清寒警告保持距离',
                  knownBy: ['user'],
                  quotes: ['别靠太近，各走各的路。'],
                }],
              }),
            },
          }],
        }),
      },
    });
    assert.deepEqual(res.processedFloors, [0]);
    const obs = ledger.observations.find(o => o.id === 'obs_q1');
    assert.ok(obs);
    assert.equal(obs.verifiedQuotes.length, 1);
    assert.equal(obs.verifiedQuotes[0].verified, true, 'plain string quote matching floor text should be verified: true');
  });

  it('#12: Reflector does not set hadLlmWork on safety refusal and isolates per-peer LLM errors', async () => {
    const ledger = createEmptyLedger();
    ledger.peers.peer_a = { id: 'peer_a', name: '甲', tier: 'core', status: 'active' };
    ledger.peers.peer_b = { id: 'peer_b', name: '乙', tier: 'core', status: 'active' };

    // Case 1: all peers skipped by safety -> ran should be false
    const safetyRes = await runDialecticReflector({
      ledger,
      currentFloor: 5,
      apiConfig: {
        channel: 'direct',
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: async () => jsonRes({
          choices: [{ finish_reason: 'content_filter', message: { content: '' } }],
        }),
      },
    });
    assert.equal(safetyRes.ran, false, 'Reflector should not report ran:true when all peers were skipped by safety');

    // Case 2: peer_a returns malformed JSON, peer_b succeeds -> peer_b still processes cleanly
    let callIdx = 0;
    const partialRes = await runDialecticReflector({
      ledger,
      currentFloor: 5,
      apiConfig: {
        channel: 'direct',
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: async () => {
          callIdx++;
          if (callIdx === 1) {
            return jsonRes({
              choices: [{ message: { content: 'not valid json {{{' } }],
            });
          }
          return jsonRes({
            choices: [{ message: { content: JSON.stringify({ status: 'no_new_anomaly', peerId: 'peer_b' }) } }],
          });
        },
      },
    });
    assert.equal(partialRes.ran, true, 'Reflector should survive one peer error and process remaining peers');
    assert.deepEqual(partialRes.noNewAnomalyPeers, ['peer_b']);
  });

  it('#13: Observer peerSignals only upgrades tier and never silently demotes core -> transient/recurring', () => {
    const ledger = createEmptyLedger();
    applyObserverDelta(ledger, 0, {
      peerSignals: [{ id: 'peer_su', name: '苏清寒', tier: 'core', summary: '剑修' }],
    });
    assert.equal(ledger.peers.peer_su.tier, 'core');

    applyObserverDelta(ledger, 1, {
      peerSignals: [{ id: 'peer_su', name: '苏清寒', tier: 'transient' }],
    });
    assert.equal(ledger.peers.peer_su.tier, 'core', 'Observer signal must not demote core -> transient');

    applyObserverDelta(ledger, 2, {
      peerSignals: [{ id: 'peer_su', name: '苏清寒', tier: 'recurring' }],
    });
    assert.equal(ledger.peers.peer_su.tier, 'core', 'Observer signal must not demote core -> recurring');

    // Upgrades still work: transient -> recurring -> core
    applyObserverDelta(ledger, 3, {
      peerSignals: [{ id: 'peer_new', name: '路人甲', tier: 'transient' }],
    });
    assert.equal(ledger.peers.peer_new.tier, 'transient');
    applyObserverDelta(ledger, 4, {
      peerSignals: [{ id: 'peer_new', name: '路人甲', tier: 'recurring' }],
    });
    assert.equal(ledger.peers.peer_new.tier, 'recurring');
  });
});
