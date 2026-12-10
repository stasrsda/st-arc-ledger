import test from 'node:test';
import assert from 'node:assert/strict';

import { createArcLedgerController } from '../index.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { applyObserverDelta, createEmptyLedger } from '../src/ledger-store.js';

function createMockSTContext(overrides = {}) {
  const prompts = new Map();
  const registeredTools = new Map();
  const unregisteredNames = [];
  const listeners = {};
  let saveSettingsCalls = 0;
  let saveMetadataCalls = 0;

  const ctx = {
    chatId: 'chat_v2_test_1',
    characterId: 0,
    groupId: null,
    name1: '陆沉',
    name2: '苏清寒',
    maxContext: 32000,
    characters: [
      {
        name: '苏清寒',
        description: '外冷内热的剑宗师姐，掌管宗门密卷。',
      },
    ],
    extensionSettings: {},
    chatMetadata: {},
    chat: [
      {
        name: '苏清寒',
        is_user: false,
        mes: '破庙外暴雨倾盆，苏清寒握紧长剑立在门边。',
      },
      {
        name: '陆沉',
        is_user: true,
        mes: '我把外袍递给她挡风。',
      },
      {
        name: '苏清寒',
        is_user: false,
        mes: '她接过外袍低声道：“等雨停了，我陪你去东海看日出。”',
      },
      {
        name: '陆沉',
        is_user: true,
        mes: '现在只剩我们两个人，你袖子里的密信不看看吗？',
      },
    ],
    event_types: {
      CHAT_CHANGED: 'chat_changed',
      MESSAGE_SWIPED: 'message_swiped',
      MESSAGE_DELETED: 'message_deleted',
      MESSAGE_EDITED: 'message_edited',
      MESSAGE_RECEIVED: 'message_received',
      GENERATION_STOPPED: 'generation_stopped',
    },
    eventSource: {
      on(evt, fn) {
        (listeners[evt] = listeners[evt] || []).push(fn);
      },
      emit(evt, ...args) {
        for (const fn of listeners[evt] || []) fn(...args);
      },
    },
    setExtensionPrompt(key, value, position, depth, scan, role) {
      prompts.set(key, { value, position, depth, scan, role });
    },
    isToolCallingSupported() {
      return true;
    },
    registerFunctionTool(tool) {
      registeredTools.set(tool.name, tool);
    },
    unregisterFunctionTool(name) {
      unregisteredNames.push(name);
      registeredTools.delete(name);
    },
    saveSettingsDebounced() {
      saveSettingsCalls += 1;
    },
    async saveMetadata() {
      saveMetadataCalls += 1;
    },
    getRequestHeaders() {
      return { 'X-CSRF-Token': 'test-token' };
    },
    ...overrides,
  };

  return {
    ctx,
    prompts,
    registeredTools,
    unregisteredNames,
    getSaveSettingsCalls: () => saveSettingsCalls,
    getSaveMetadataCalls: () => saveMetadataCalls,
  };
}

function createJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
  };
}

test('Task 10.1: native ST group chat (ctx.groupId) puts controller to sleep with zero prompts, zero writes, and unregisters arc_* tools', async () => {
  const { ctx, prompts, registeredTools, unregisteredNames } = createMockSTContext({
    groupId: 'group_tavern_99',
  });
  // Pre-register a stale arc_* tool to verify cleanup
  registeredTools.set('arc_search_ledger', { name: 'arc_search_ledger' });

  let fetchCalled = 0;
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async () => {
      fetchCalled += 1;
      return createJsonResponse({});
    },
  });

  await controller.onChatChanged();
  const status = controller.getRuntimeStatus();
  assert.equal(status.sleeping, true);
  assert.equal(status.sleepingReason, 'group_chat_unsupported_v2');
  assert.equal(registeredTools.size, 0);
  assert.ok(unregisteredNames.includes('arc_search_ledger'));

  let aborted = false;
  await controller.onGenerateInterceptor(ctx.chat, 32000, v => { aborted = Boolean(v); }, 'normal');

  assert.equal(aborted, false);
  assert.equal(fetchCalled, 0);
  assert.equal(prompts.get('arc_ledger_static')?.value || '', '');
  assert.equal(prompts.get('arc_ledger_dynamic')?.value || '', '');
  assert.equal(ctx.chatMetadata.arc_ledger_ref, undefined);
});

test('Task 10.2: migrates compatible legacy extensionSettings.arcLedger API config to arcLedgerV2 without migrating legacy chatMetadata.arcLedger', async () => {
  const { ctx } = createMockSTContext({
    extensionSettings: {
      arcLedger: {
        enabled: true,
        retrieverApi: {
          channel: 'direct',
          baseUrl: 'https://legacy-api.example/v1',
          apiKey: 'sk-legacy-123',
          model: 'gpt-4.1-mini',
          profileId: 'prof_old',
        },
      },
    },
    chatMetadata: {
      arcLedger: {
        ops: { old_branch: { new_events: [{ id: 'evt_old' }] } },
      },
    },
  });

  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
  });

  const settings = controller.getSettings();
  assert.ok(ctx.extensionSettings.arcLedgerV2);
  assert.equal(settings.apiConfig.baseUrl, 'https://legacy-api.example/v1');
  assert.equal(settings.apiConfig.apiKey, 'sk-legacy-123');
  assert.equal(settings.apiConfig.model, 'gpt-4.1-mini');
  assert.equal(settings.apiConfig.profileId, 'prof_old');
  assert.equal(settings.apiConfig.channel, 'direct');

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  assert.equal(ledger.schemaVersion, 2);
  assert.equal(ledger.observations.length, 0, 'legacy chatMetadata.arcLedger must NOT be migrated into v2 ledger');
});

test('Task 10.3: Mode 1 (pure_wide_prefix) sets arc_ledger_static and arc_ledger_dynamic, keeps static prefix byte-identical across turns, and skips latest floor', async () => {
  const { ctx, prompts } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const observedFloors = [];

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (url, opts) => {
      // Capture Observer LLM calls to inspect which floors were sent
      const body = JSON.parse(opts.body);
      const userPrompt = body.messages?.find(m => m.role === 'user')?.content || '';
      const matches = [...userPrompt.matchAll(/\[(?:Floor|楼层)\s*#?(\d+)\]/gi)];
      for (const m of matches) observedFloors.push(Number(m[1]));
      return createJsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                observations: [],
                sceneState: { location: '破庙', presentPeers: ['peer_su'] },
              }),
            },
          },
        ],
      });
    },
  });

  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-secondary.local/v1',
      apiKey: 'sk-test',
      model: 'mock-observer',
    },
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  applyObserverDelta(
    ledger,
    0,
    {
      observations: [
        {
          id: 'obs_0',
          category: 'event',
          fact: '暴雨夜两人在破庙初遇避雨。',
          actors: ['peer_su', 'user'],
          knownBy: ['peer_su', 'user'],
          pinned: true,
        },
      ],
      peers: [{ id: 'peer_su', name: '苏清寒', tier: 'core', inScene: true }],
    },
    { floorFingerprint: { len: ctx.chat[0].mes.length, hash: 'fp0' } },
  );
  ledger.worldState.sceneState.location = '荒山破庙';
  ledger.worldState.sceneState.presentPeers = ['peer_su', 'user'];

  // Turn 1
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  const staticTurn1 = prompts.get('arc_ledger_static')?.value;
  const dynamicTurn1 = prompts.get('arc_ledger_dynamic')?.value;
  assert.ok(staticTurn1 && staticTurn1.includes('暴雨夜两人在破庙初遇避雨'));
  assert.ok(dynamicTurn1 && dynamicTurn1.includes('<arc_ledger_dynamic>'));

  // Latest floor (index 3 = chat.length - 1) must NEVER be archived by waterline/observer
  assert.ok(ledger.lastArchivedFloor <= ctx.chat.length - 2);
  assert.equal(ledger.floorIndex[ctx.chat.length - 1], undefined);

  // Turn 2: append another turn, static prefix must remain byte-identical until Reflector/manual refresh
  ctx.chat.push({ name: '苏清寒', is_user: false, mes: '她微微垂眸，展开了半封密信。' });
  ctx.chat.push({ name: '陆沉', is_user: true, mes: '信上写了什么？' });

  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  const staticTurn2 = prompts.get('arc_ledger_static')?.value;
  assert.equal(staticTurn2, staticTurn1, 'frozen static prefix must remain byte-identical across consecutive turns');
  assert.ok(ledger.staticPrefixSnapshot.reusedTurns >= 1);
});

test('Task 10.4: Mode 2 (hybrid_subagent) records trace; Mode 3 (native_main_tools) registers/unregisters arc_* tools and falls back when unsupported', async () => {
  let toolCallingSupported = true;
  const { ctx, prompts, registeredTools, unregisteredNames } = createMockSTContext({
    isToolCallingSupported: () => toolCallingSupported,
  });
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async () =>
      createJsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  {
                    summary: '苏清寒袖中滑落半封火漆密信尚未拆阅。',
                    sourceObsIds: ['obs_letter'],
                  },
                ],
              }),
            },
          },
        ],
      }),
  });

  controller.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'always',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-secondary.local/v1',
      apiKey: 'sk-test',
      model: 'mock-subagent',
    },
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  applyObserverDelta(
    ledger,
    2,
    {
      observations: [
        {
          id: 'obs_letter',
          category: 'item',
          fact: '苏清寒袖中滑落半封火漆密信尚未拆阅。',
          knownBy: ['peer_su', 'user'],
        },
      ],
      peers: [{ id: 'peer_su', name: '苏清寒', tier: 'core', inScene: true }],
    },
    { floorFingerprint: { len: ctx.chat[2].mes.length, hash: 'fp2' } },
  );

  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  const traces = controller.getTraceLog();
  assert.ok(traces.length >= 1, 'Mode 2 subagent must record trace entries');
  assert.ok(prompts.get('arc_ledger_dynamic')?.value.includes('火漆密信'));

  // Switch to Mode 3 (supported) -> registers 4 arc_* tools
  controller.updateSettings({ readMode: 'native_main_tools' });
  await controller.onChatChanged();
  assert.equal(registeredTools.size, 4);
  for (const name of registeredTools.keys()) {
    assert.ok(name.startsWith('arc_'));
  }

  // Now simulate host disabling Tool Calling -> falls back cleanly with reason and unregisters tools
  toolCallingSupported = false;
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  const status = controller.getRuntimeStatus();
  assert.equal(registeredTools.size, 0);
  assert.ok(unregisteredNames.some(n => n.startsWith('arc_')));
  assert.ok(status.nativeToolsFallbackReason, 'must expose fallback reason when isToolCallingSupported() is false');
  assert.equal(status.effectiveReadMode, 'hybrid_subagent');
});

test('Task 10.5: onChatChanged rotates sessionToken and aborts stale in-flight writes (Review Focus #2)', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });

  let inFlightAborted = false;
  let releaseSlowFetch;
  const slowFetchStarted = new Promise(resolve => {
    releaseSlowFetch = resolve;
  });

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (_url, opts) => {
      releaseSlowFetch();
      return new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) {
          inFlightAborted = true;
          return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }
        opts?.signal?.addEventListener('abort', () => {
          inFlightAborted = true;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    },
  });

  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-secondary.local/v1',
      apiKey: 'sk-test',
      model: 'mock-observer',
    },
  });

  await controller.onChatChanged();
  const ledgerA = controller.getActiveLedger();
  const tokenBefore = ledgerA.sessionToken;

  // Kick off background backfill (in-flight write)
  const backfillPromise = controller.runBackfill({ batchSize: 2 });
  await slowFetchStarted;

  // Switch chat while Observer write is in-flight!
  ctx.chatId = 'chat_v2_test_2';
  ctx.chatMetadata = {};
  await controller.onChatChanged();
  await backfillPromise;

  const ledgerB = controller.getActiveLedger();
  assert.equal(inFlightAborted, true, 'in-flight write AbortController must be aborted on chat switch');
  assert.notEqual(ledgerB.sessionToken, tokenBefore, 'sessionToken must rotate on chat switch');
  assert.equal(ledgerA.observations.length, 0, 'aborted stale write must not mutate old ledger');
});

test('Task 10.6: enhancement slot error surfaces in getVisibleErrors() and aborts send in strictHaltOnError mode', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (url) => {
      if (String(url).includes('decision-router')) {
        return createJsonResponse({ error: { message: 'router gateway down' } }, 502);
      }
      return createJsonResponse({
        choices: [{ message: { content: JSON.stringify({ briefing_items: [], observations: [] }) } }],
      });
    },
  });

  controller.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'auto',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-secondary.local/v1',
      apiKey: 'sk-test',
      model: 'mock-subagent',
    },
    decisionRouterConfig: {
      enabled: true,
      baseUrl: 'https://decision-router.local/v1',
      apiKey: 'sk-router',
      model: 'fast-router',
      timeoutMs: 500,
      strictHaltOnError: false,
    },
  });

  await controller.onChatChanged();

  // Case A: non-blocking default -> records visible error, does NOT call abort(true)
  let abortCalled = false;
  await controller.onGenerateInterceptor(ctx.chat, 32000, v => { abortCalled = Boolean(v); }, 'normal');
  assert.equal(abortCalled, false);
  const errorsA = controller.getVisibleErrors();
  assert.ok(errorsA.length >= 1, 'router error must be surfaced in getVisibleErrors()');
  assert.equal(errorsA[errorsA.length - 1].slot, 'decision_router');
  assert.equal(errorsA[errorsA.length - 1].httpStatus, 502);

  // Case B: strictHaltOnError: true -> calls abort(true) and surfaces diagnostic
  controller.updateSettings({
    decisionRouterConfig: {
      enabled: true,
      baseUrl: 'https://decision-router.local/v1',
      apiKey: 'sk-router',
      model: 'fast-router',
      timeoutMs: 500,
      strictHaltOnError: true,
    },
  });

  let strictAbortVal = false;
  await controller.onGenerateInterceptor(ctx.chat, 32000, v => { strictAbortVal = Boolean(v); }, 'normal');
  assert.equal(strictAbortVal, true, 'strictHaltOnError must invoke abort(true) during onGenerateInterceptor');
  const errorsB = controller.getVisibleErrors();
  assert.ok(errorsB.length >= 2);
});

test('Task 10.7 (Review Round 1): saveActiveLedger({ immediate: true }) persists edits and sets arc_ledger_ref', async () => {
  const { ctx, getSaveMetadataCalls } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  ledger.observations.push({
    id: 'obs_ui_edit_1',
    sourceFloor: 0,
    category: 'event',
    frame: 'present',
    fact: '用户通过 UI 手动添加的观察事实',
    knownBy: ['user'],
    pinned: true,
    userLocked: true,
    verifiedQuotes: [],
  });

  const ref = await controller.saveActiveLedger({ immediate: true });
  assert.ok(ref && ref.ledgerId === ledger.ledgerId, 'saveActiveLedger({ immediate: true }) must persist and return thin ref');
  assert.ok(ctx.chatMetadata.arc_ledger_ref, 'ctx.chatMetadata.arc_ledger_ref must be written');
  assert.ok(getSaveMetadataCalls() >= 1, 'ctx.saveMetadata must be invoked');

  const reloaded = await storageAdapter.loadLedger(ref, ctx.chatId);
  assert.equal(reloaded.status, 'ok');
  assert.equal(reloaded.ledger.observations.length, 1);
  assert.equal(reloaded.ledger.observations[0].id, 'obs_ui_edit_1');
});

test('Task 10.8 (Review Round 1): syncWaterlineNow detects dirtyFloors on edit and truncates+persists with undo on delete', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  applyObserverDelta(
    ledger,
    0,
    { observations: [{ id: 'obs_f0', category: 'event', fact: '初始楼层0' }] },
    { floorFingerprint: { len: ctx.chat[0].mes.length, hash: 'orig_f0' } },
  );
  applyObserverDelta(
    ledger,
    2,
    { observations: [{ id: 'obs_f2', category: 'event', fact: '楼层2事件' }] },
    { floorFingerprint: { len: ctx.chat[2].mes.length, hash: 'orig_f2' } },
  );

  // Simulate editing floor 0 -> syncWaterlineNow must surface dirtyFloors
  ctx.chat[0].mes = '完全改写后的破庙开场剧情，正文长度和指纹均已变化。';
  const editRes = await controller.syncWaterlineNow();
  assert.ok(editRes.dirtyFloors.includes(0), 'syncWaterlineNow must detect dirty floor 0');
  assert.ok(controller.getRuntimeStatus().dirtyFloors.includes(0));

  // Simulate deleting floors 2 and 3 -> eligible floor shrinks to 0, triggering truncation + undo + persist
  ctx.chat.splice(2, 2);
  const delRes = await controller.syncWaterlineNow();
  assert.equal(delRes.truncated, true);
  assert.equal(controller.getRuntimeStatus().hasDeleteUndo, true);
  assert.ok(ctx.chatMetadata.arc_ledger_ref, 'truncation must persist ledger ref');
});

test('Task 10.9 (Review Round 1): Decision Router receives v2 thread schema (title/detail/triggerCues) and custom tables use tableId schema contract', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  let capturedRouterPrompt = '';

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (url, opts) => {
      if (String(url).includes('decision-router')) {
        capturedRouterPrompt = opts.body;
        return createJsonResponse({
          choices: [{ message: { content: JSON.stringify({ trigger_deep_recall: false, scene_changed: false }) } }],
        });
      }
      return createJsonResponse({ choices: [{ message: { content: '{}' } }] });
    },
  });

  controller.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'auto',
    decisionRouterConfig: {
      enabled: true,
      baseUrl: 'https://decision-router.local/v1',
      apiKey: 'sk-r',
      model: 'fast-r',
      timeoutMs: 500,
    },
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  applyObserverDelta(
    ledger,
    1,
    {
      threads: [
        {
          id: 'th_v2_1',
          type: 'plot_mystery',
          title: '火漆密信之谜',
          detail: '苏清寒袖中滑落的密信尚未拆封',
          involvedPeers: ['peer_su'],
          knownBy: ['peer_su', 'user'],
          triggerCues: ['密信', '火漆'],
          status: 'armed',
        },
      ],
    },
    { floorFingerprint: { len: ctx.chat[1].mes.length, hash: 'fp1' } },
  );

  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.ok(capturedRouterPrompt.includes('火漆密信之谜'), 'Decision Router candidate text must include v2 thread.title');
  assert.ok(capturedRouterPrompt.includes('火漆'), 'Decision Router candidate text must include v2 thread.triggerCues');

  // Verify confirmSchemaProposal works with tableId contract (normalized to tbl_sect_arts)
  const applied = await controller.confirmSchemaProposal({
    tables: [
      {
        tableId: 'tbl_sect_arts',
        name: '宗门功法表',
        primaryKey: 'name',
        columns: [
          { key: 'name', label: '功法' },
          { key: 'realm', label: '境界' },
        ],
      },
    ],
  });
  assert.deepEqual(applied.addedTables, ['tbl_sect_arts']);
  assert.equal(ledger.customTables.tbl_sect_arts?.schema?.tableId, 'tbl_sect_arts');
});

test('Auto-archive settings: autoArchiveEnabled, archiveEveryNFloors cadence, and skipLatestFloor toggle', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  let observerCalls = 0;

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async () => {
      observerCalls++;
      return createJsonResponse({
        choices: [{ message: { content: JSON.stringify({ observations: [] }) } }],
      });
    },
  });

  // 1. autoArchiveEnabled: false -> no automatic observer call on generate or message received
  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    autoArchiveEnabled: false,
    archiveEveryNFloors: 1,
    skipLatestFloor: true,
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-obs.local/v1',
      apiKey: 'sk-obs',
      model: 'mock-obs',
    },
  });
  await controller.onChatChanged();
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  await controller.onMessageReceived();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(observerCalls, 0, 'autoArchiveEnabled=false must not schedule automatic observer');

  // 2. archiveEveryNFloors: 4 with only 3 eligible floors (chat.length=4, skipLatestFloor=true -> 0,1,2) -> does NOT trigger
  controller.updateSettings({
    autoArchiveEnabled: true,
    archiveEveryNFloors: 4,
    skipLatestFloor: true,
  });
  await controller.onMessageReceived();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(observerCalls, 0, 'must wait until pendingFloors.length >= archiveEveryNFloors');
  assert.deepEqual(controller.getRuntimeStatus().pendingFloors, [0, 1, 2]);

  // 3. Turn off skipLatestFloor -> eligible floors become [0, 1, 2, 3] (4 >= 4) -> triggers automatic observer!
  controller.updateSettings({
    skipLatestFloor: false,
  });
  await controller.onMessageReceived();
  await new Promise(r => setTimeout(r, 80));
  assert.ok(observerCalls >= 1, 'skipLatestFloor=false should include latest floor and trigger observer when threshold is met');
  assert.equal(controller.getActiveLedger().lastArchivedFloor, 3, 'latest floor #3 should be archived when skipLatestFloor=false');
});

test('Reflector cheap-model routing: reflectorApiConfig routes Reflector separately from Observer/Main API', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const calledUrls = [];

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes('cheap-reflector.local')) {
        return createJsonResponse({
          choices: [{ message: { content: JSON.stringify({ peerId: 'p_su', status: 'no_new_anomaly' }) } }],
        });
      }
      return createJsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              floors: [
                {
                  floor: 0,
                  frame: 'present',
                  peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
                  observations: [{ id: 'obs_r0', fact: '初遇', knownBy: ['user', 'p_su'] }],
                },
                { floor: 1, frame: 'present', observations: [] },
                { floor: 2, frame: 'present', observations: [] },
              ],
            }),
          },
        }],
      });
    },
  });

  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    reflectorInterval: 2,
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://main-quota.local/v1',
      apiKey: 'sk-main',
      model: 'flagship-limited',
    },
    reflectorApiConfig: {
      useSameAsObserver: false,
      channel: 'direct',
      baseUrl: 'https://cheap-reflector.local/v1',
      apiKey: 'sk-cheap',
      model: 'cheap-flash',
    },
  });

  await controller.onChatChanged();
  await controller.runBackfill({ batchSize: 20 });

  assert.ok(calledUrls.some(u => u.includes('main-quota.local')), 'Observer must call main/observer API');
  assert.ok(calledUrls.some(u => u.includes('cheap-reflector.local')), 'Reflector must route to cheap reflectorApiConfig');
  assert.equal(calledUrls.filter(u => u.includes('main-quota.local')).length, 1, 'Main quota API must only be called once for Observer');
});

test('customPrompts overrides Observer and Reflector system prompts when configured', async () => {
  const { ctx } = createMockSTContext();
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const capturedSysPrompts = [];

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      capturedSysPrompts.push({ url: String(url), sys: body.messages?.[0]?.content || '' });
      if (String(url).includes('refl')) {
        return createJsonResponse({
          choices: [{ message: { content: JSON.stringify({ peerId: 'p_su', status: 'no_new_anomaly' }) } }],
        });
      }
      return createJsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              floors: [
                { floor: 0, frame: 'present', peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }], observations: [{ id: 'o_cp0', fact: '测试', knownBy: ['user', 'p_su'] }] },
                { floor: 1, frame: 'present', observations: [] },
                { floor: 2, frame: 'present', observations: [] },
              ],
            }),
          },
        }],
      });
    },
  });

  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    reflectorInterval: 2,
    apiConfig: { channel: 'direct', baseUrl: 'https://obs.local/v1', apiKey: 'k', model: 'm' },
    reflectorApiConfig: { useSameAsObserver: false, channel: 'direct', baseUrl: 'https://refl.local/v1', apiKey: 'k', model: 'm' },
    customPrompts: {
      observer: 'CUSTOM_OBSERVER_PROMPT_TOKEN_XYZ',
      reflector: 'CUSTOM_REFLECTOR_PROMPT_TOKEN_ABC',
    },
  });

  await controller.onChatChanged();
  await controller.runBackfill({ batchSize: 20 });

  assert.ok(capturedSysPrompts.some(p => p.url.includes('obs.local') && p.sys === 'CUSTOM_OBSERVER_PROMPT_TOKEN_XYZ'));
  assert.ok(capturedSysPrompts.some(p => p.url.includes('refl.local') && p.sys === 'CUSTOM_REFLECTOR_PROMPT_TOKEN_ABC'));
});



