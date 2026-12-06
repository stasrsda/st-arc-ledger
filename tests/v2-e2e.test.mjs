import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { createArcLedgerController } from '../index.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  setEntityFieldLock,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';
import {
  BUDGET_PRESETS,
  getOrRefreshStaticPrefix,
  compileDynamicInjection,
} from '../src/compiler.js';
import {
  runObserverBatch,
  runDialecticReflector,
} from '../src/write-agents.js';
import { computeFingerprint } from '../src/message-key.js';

function createJsonResponse(body, status = 200) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Map(),
    async text() {
      return raw;
    },
    async json() {
      return JSON.parse(raw);
    },
  };
}

function createMockSTHost(overrides = {}) {
  const prompts = new Map();
  const registeredTools = new Map();
  const unregisteredNames = [];
  const listeners = {};
  let saveSettingsCalls = 0;
  let saveMetadataCalls = 0;

  const ctx = {
    chatId: 'chat_e2e_1',
    characterId: 0,
    groupId: null,
    name1: '陆沉',
    name2: '苏清寒',
    maxContext: 64000,
    characters: [
      {
        name: '苏清寒',
        description: '外冷内热的剑宗师姐，表面疏离，实则暗中护短。',
      },
    ],
    extensionSettings: {},
    chatMetadata: {},
    chat: [],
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
      return { 'X-CSRF-Token': 'e2e-csrf' };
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

function buildScaleSandboxFixture(floorCount = 1500) {
  const ledger = createEmptyLedger({ ledgerId: 'lg_scale_1500', boundChatId: 'chat_scale_1500' });
  const chat = [];

  const corePeers = [
    { id: 'p_su', name: '苏清寒', tier: 'core', status: 'active', summary: '青冥剑宗大师姐，掌管密卷。', currentMindset: '警惕暗桩，暗中护持陆沉' },
    { id: 'p_lin', name: '林掌柜', tier: 'recurring', status: 'active', summary: '听雪楼茶肆掌柜，消息灵通。', currentMindset: '待客周全，观察局势' },
    { id: 'p_shen', name: '沈墨', tier: 'core', status: 'active', summary: '大理寺少卿，追查青铜令案。', currentMindset: '冷静推演线索' },
  ];
  for (const p of corePeers) {
    ledger.peers[p.id] = {
      ...p,
      aliases: [],
      mergedInto: null,
      factionIds: ['fac_sword'],
      currentLocationId: 'loc_tavern',
      sourceFloor: 0,
      lastSeenFloor: floorCount - 5,
      mentionCount: 80,
      interactionCount: 40,
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };
  }
  for (let d = 0; d < 18; d++) {
    const pid = `p_dorm_${d}`;
    ledger.peers[pid] = {
      id: pid,
      name: `江湖过客${d}`,
      aliases: [],
      tier: 'transient',
      status: 'dormant',
      mergedInto: null,
      factionIds: [],
      currentLocationId: null,
      sourceFloor: d * 30,
      lastSeenFloor: d * 30 + 2,
      mentionCount: 2,
      interactionCount: 1,
      summary: `第${d * 30}楼偶遇的散修`,
      currentMindset: '',
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };
  }

  ledger.relations = [
    {
      id: 'rel_su_user',
      fromId: 'p_su',
      toId: 'user',
      surfaceAttitude: '外冷内守',
      innerAttitude: '高度信任并暗中掩护',
      openKnots: [
        { id: 'knot_1', desc: '师门密信尚未坦白', intensity: 'high', sinceFloor: 120, status: 'open', userLocked: false },
      ],
      sharedHabits: [
        {
          id: 'hab_1',
          cue: '听见檐角风铃响',
          behavior: '苏清寒会先一步侧身挡在门前',
          evidenceFloors: [18, 240],
          cooldownFloors: 8,
          lastTriggeredFloor: 240,
          userLocked: false,
        },
      ],
      sourceFloor: 10,
      userLocked: false,
    },
  ];

  ledger.threads = [
    {
      id: 'th_bronze',
      type: 'plot_mystery',
      title: '青铜密令下落',
      detail: '黑衣人遗落的半枚青铜令仍藏在暗格中。',
      involvedPeers: ['p_su', 'user'],
      knownBy: ['p_su', 'user'],
      triggerCues: ['青铜令', '暗格'],
      status: 'armed',
      sourceFloor: 50,
      userLocked: false,
    },
    {
      id: 'th_tea',
      type: 'unfinished_action',
      title: '茶肆密谈之约',
      detail: '林掌柜约定三日后子时备好陈年碧螺春。',
      involvedPeers: ['p_lin', 'user'],
      knownBy: ['p_lin', 'user'],
      triggerCues: ['茶肆', '子时'],
      status: 'open',
      sourceFloor: 1400,
      userLocked: false,
    },
  ];

  ledger.worldState = {
    sceneState: {
      storyTime: '天启三年秋·子夜',
      location: '临安听雪楼二层雅间',
      presentPeers: ['user', 'p_su', 'p_lin'],
      atmosphere: '细雨微凉，灯火摇曳',
      ongoingActivity: '核对商路账簿',
      sourceFloor: floorCount - 2,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    },
    locations: [
      { id: 'loc_tavern', name: '听雪楼', status: '表面平静，暗哨已撤', factionIds: ['fac_tea'], clues: ['后院暗门'], description: '临安城东茶楼', sourceFloor: 12, userLocked: false },
    ],
    factions: [
      { id: 'fac_sword', name: '青冥剑宗', stance: '中立观望', relationsSummary: '与大理寺保持有限合作', currentActivity: '清点失落密卷', description: '江南名门', sourceFloor: 0, userLocked: false },
    ],
    items: [
      { id: 'itm_token', name: '半枚青铜令', owner: 'p_su', origin: '破庙黑衣人遗落', secrets: '刻有内廷暗纹', triggerMeaning: '涉及十年前旧案', description: '冷硬沉重', sourceFloor: 4, userLocked: false },
    ],
  };

  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_clues',
    name: '卷宗线索表',
    primaryKey: 'code',
    columns: [
      { key: 'code', label: '编号', type: 'string', required: true },
      { key: 'summary', label: '线索摘要', type: 'string' },
      { key: 'holder', label: '知情人', type: 'string' },
    ],
  });
  for (let r = 0; r < 12; r++) {
    upsertCustomTableRow(
      ledger,
      'tbl_clues',
      { code: `CLUE_${r}`, summary: `临安旧案第${r}号证物记录`, holder: r % 2 === 0 ? '苏清寒' : '沈墨' },
      { sourceFloor: r * 100 + 5, fromUser: false },
    );
  }

  for (let e = 0; e < 12; e++) {
    ledger.epochs.push({
      id: `ep_${e}`,
      title: `第${e + 1}卷·旧案余波`,
      startFloor: e * 110,
      endFloor: (e + 1) * 110 - 1,
      summary: `第${e * 110}至${(e + 1) * 110 - 1}楼阶段推进：追查青铜令与临安暗桩，多方势力博弈逐步明朗。`,
      keyTurns: [`#${e * 110 + 15}楼暗查账册`, `#${e * 110 + 70}楼夜探西市`],
      consequences: ['线索收拢至听雪楼'],
      representativeQuoteIds: [],
      foldedObservationIds: [],
      sourceFloor: (e + 1) * 110 - 1,
      createdAt: 1700000000000 + e,
      userLocked: false,
    });
  }

  const archivedCeiling = floorCount - 2; // leave floorCount - 1 as latest unarchived floor
  for (let f = 0; f < floorCount; f++) {
    const isUser = f % 2 === 1;
    const text = isUser
      ? `第${f}楼陆沉低声询问茶肆账簿与西市货船的动向。`
      : `第${f}楼苏清寒轻拂袖口，注视窗外雨丝，答道：“按原计划行事即可。”`;
    chat.push({
      name: isUser ? '陆沉' : '苏清寒',
      is_user: isUser,
      mes: text,
    });

    if (f <= archivedCeiling) {
      ledger.floorIndex[f] = {
        floor: f,
        fingerprint: computeFingerprint(text),
        swipeId: 0,
        status: 'archived',
        updatedAt: 1700000000000 + f,
      };
      if (f % 3 === 0) {
        const isArchivedOld = f < 1320;
        ledger.observations.push({
          id: `obs_${f}`,
          sourceFloor: f,
          storyTime: `第${Math.floor(f / 50) + 1}日`,
          frame: 'present',
          category: f % 9 === 0 ? 'clue' : 'event',
          visibility: 'spoken',
          knownBy: ['user', 'p_su'],
          fact: `第${f}楼发生临安调查事件，记录货栈往来与暗号核对细节。`,
          claims: [],
          verifiedQuotes: f % 15 === 0
            ? [{ speaker: 'p_su', floor: f, text: '按原计划行事即可。', verified: true }]
            : [],
          priority: f % 60 === 0 ? 'high' : 'normal',
          pinned: f < 6,
          archived: isArchivedOld,
          ...(isArchivedOld ? { epochId: `ep_${Math.min(11, Math.floor(f / 110))}` } : {}),
          lockedFields: [],
          fieldLockFloors: {},
          userLocked: false,
        });
      }
    }
  }

  ledger.lastArchivedFloor = archivedCeiling;
  ledger.lastReflectorFloor = archivedCeiling;
  return { ledger, chat };
}

test('E2E 1: 1,500-floor scale compilation < 150ms, <= 45000 budget, frozen static prefix across 7 turns & live @D1 deltas', async () => {
  const { ledger, chat } = buildScaleSandboxFixture(1500);
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  const { ctx, prompts } = createMockSTHost({
    chatId: 'chat_scale_1500',
    chat,
  });

  // Pre-seed storage so onChatChanged loads the 1,500-floor ledger cleanly
  const ref = await storageAdapter.saveLedger(ledger, {
    chatMetadata: ctx.chatMetadata,
    currentChatId: ctx.chatId,
    immediate: true,
  });
  assert.ok(ref);

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
  });
  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    budgetPreset: 'deep_sandbox',
    recentWindow: 12,
  });

  await controller.onChatChanged();
  const activeLedger = controller.getActiveLedger();
  assert.equal(activeLedger.lastArchivedFloor, 1498);

  // Benchmark cold compile under deep_sandbox (45000 budget)
  const t0 = performance.now();
  const { snapshot, rebuilt } = getOrRefreshStaticPrefix(activeLedger, {
    budgetPreset: 'deep_sandbox',
    budgetTokens: BUDGET_PRESETS.deep_sandbox,
    recentWindow: 12,
    forceRefresh: true,
  });
  const compileMs = performance.now() - t0;

  assert.equal(rebuilt, true);
  assert.ok(compileMs < 150, `expected 1500-floor compile < 150ms, got ${compileMs.toFixed(2)}ms`);
  assert.ok(snapshot.tokenEstimate <= BUDGET_PRESETS.deep_sandbox, `expected tokenEstimate <= 45000, got ${snapshot.tokenEstimate}`);
  assert.ok(snapshot.text.startsWith('<arc_ledger_static>'));
  assert.ok(!snapshot.text.includes('临安听雪楼二层雅间'), 'static prefix must NOT contain volatile sceneState');

  // Freeze baseline and step through 7 consecutive turns before next Reflector cycle
  const baselineStatic = snapshot.text;
  let prevReused = snapshot.reusedTurns;

  for (let turn = 1; turn <= 7; turn++) {
    const newFloorIdx = ctx.chat.length;
    ctx.chat.push({
      name: turn % 2 === 1 ? '陆沉' : '苏清寒',
      is_user: turn % 2 === 1,
      mes: `第${turn}回合新增对话：确认青铜令与听雪楼后门暗道。`,
    });

    // Mutate live sceneState & append post-checkpoint observation delta (without running Reflector)
    activeLedger.worldState.sceneState.location = `临安听雪楼密室·第${turn}阶段`;
    activeLedger.worldState.sceneState.atmosphere = `夜色渐深·回合${turn}`;
    if (turn === 3) {
      applyObserverDelta(
        activeLedger,
        newFloorIdx - 1,
        {
          observations: [
            {
              id: 'obs_post_ckpt_turn3',
              category: 'clue',
              fact: '快照后新增线索：密室墙砖后露出半截铁钥。',
              knownBy: ['user', 'p_su'],
            },
          ],
        },
        { floorFingerprint: computeFingerprint(ctx.chat[newFloorIdx - 1].mes) },
      );
    }

    await controller.onGenerateInterceptor(ctx.chat, 64000, () => {}, 'normal');

    const staticPrompt = prompts.get('arc_ledger_static')?.value;
    const dynamicPrompt = prompts.get('arc_ledger_dynamic')?.value;

    assert.equal(
      staticPrompt,
      baselineStatic,
      `Turn ${turn}: arc_ledger_static must stay byte-identical across 7 turns before Reflector cycle`,
    );
    assert.ok(
      activeLedger.staticPrefixSnapshot.reusedTurns > prevReused,
      `Turn ${turn}: reusedTurns must increment`,
    );
    prevReused = activeLedger.staticPrefixSnapshot.reusedTurns;

    assert.ok(dynamicPrompt.includes(`临安听雪楼密室·第${turn}阶段`), `Turn ${turn}: @D1 must reflect live sceneState`);
    if (turn >= 3) {
      assert.ok(dynamicPrompt.includes('快照后新增线索：密室墙砖后露出半截铁钥'), `Turn ${turn}: @D1 must reflect post-checkpoint delta`);
    }
    // Latest floor must remain unarchived
    assert.equal(activeLedger.floorIndex[ctx.chat.length - 1], undefined);
  }
});

test('E2E 2: Full 3-Mode switching lifecycle (pure_wide_prefix -> hybrid_subagent -> native_main_tools -> pure_wide_prefix) with zero leaked arc_* tools', async () => {
  const { ctx, prompts, registeredTools, unregisteredNames } = createMockSTHost({
    chatId: 'chat_3mode_e2e',
    chat: [
      { name: '苏清寒', is_user: false, mes: '她在破庙檐下擦拭长剑。' },
      { name: '陆沉', is_user: true, mes: '把那枚铜钱拿出来看看？' },
    ],
  });
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });

  let subagentCalls = 0;
  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async () => {
      subagentCalls += 1;
      return createJsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  {
                    summary: '三年前两人曾以半枚铜钱为信物约定再会。',
                    sourceObsIds: ['obs_coin'],
                  },
                ],
              }),
            },
          },
        ],
      });
    },
  });

  controller.updateSettings({
    readMode: 'pure_wide_prefix',
    subagentGateMode: 'always',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-subagent.local/v1',
      apiKey: 'sk-e2e',
      model: 'mock-model',
    },
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();
  applyObserverDelta(
    ledger,
    0,
    {
      peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
      observations: [
        {
          id: 'obs_coin',
          category: 'item',
          fact: '三年前苏清寒与陆沉以半枚铜钱为信物。',
          knownBy: ['user', 'p_su'],
          pinned: true,
        },
      ],
      worldUpdates: {
        sceneState: { location: '荒山破庙', presentPeers: ['user', 'p_su'] },
      },
    },
    { floorFingerprint: computeFingerprint(ctx.chat[0].mes) },
  );

  // Phase 1: pure_wide_prefix
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.equal(registeredTools.size, 0);
  assert.equal(controller.getRuntimeStatus().effectiveReadMode, 'pure_wide_prefix');
  assert.equal(subagentCalls, 0);
  assert.ok(prompts.get('arc_ledger_static')?.value.includes('半枚铜钱'));

  // Phase 2: hybrid_subagent
  controller.updateSettings({ readMode: 'hybrid_subagent' });
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.equal(registeredTools.size, 0);
  assert.equal(controller.getRuntimeStatus().effectiveReadMode, 'hybrid_subagent');
  assert.equal(subagentCalls, 1);
  assert.ok(prompts.get('arc_ledger_dynamic')?.value.includes('半枚铜钱为信物'));

  // Phase 3: native_main_tools
  controller.updateSettings({ readMode: 'native_main_tools' });
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.equal(controller.getRuntimeStatus().nativeToolsActive, true);
  assert.equal(controller.getRuntimeStatus().effectiveReadMode, 'native_main_tools');
  assert.equal(registeredTools.size, 4);
  const expectedToolNames = [
    'arc_list_memory_index',
    'arc_search_ledger',
    'arc_read_raw_floors',
    'arc_inspect_entities_and_tables',
  ];
  for (const name of expectedToolNames) {
    assert.ok(registeredTools.has(name), `expected ${name} to be registered`);
  }

  // Execute one native arc_* tool directly via host registry
  const searchTool = registeredTools.get('arc_search_ledger');
  const rawToolResult = await searchTool.action({ query: '铜钱' });
  const toolResult = typeof rawToolResult === 'string' ? JSON.parse(rawToolResult) : rawToolResult;
  assert.ok(Array.isArray(toolResult.hits) && toolResult.hits.length >= 1);
  assert.equal(toolResult.hits[0].id, 'obs_coin');

  // Phase 4: switch back to pure_wide_prefix -> zero leaked arc_* tools
  controller.updateSettings({ readMode: 'pure_wide_prefix' });
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.equal(registeredTools.size, 0, 'zero arc_* tools must remain registered after switching away');
  assert.equal(controller.getRuntimeStatus().nativeToolsActive, false);
  assert.equal(controller.getRuntimeStatus().effectiveReadMode, 'pure_wide_prefix');
  for (const name of expectedToolNames) {
    assert.ok(unregisteredNames.includes(name), `expected unregisterFunctionTool(${name}) to be called`);
  }
});

test('E2E 3: Multi-NPC epistemic isolation — A<->B secret never leaks into C Reflector prompt & surfaces inline ⚠️ naming 林掌柜 in Mode 2 recall', async () => {
  const { ctx, prompts } = createMockSTHost({
    chatId: 'chat_epistemic_e2e',
    chat: [
      { name: '苏清寒', is_user: false, mes: '苏清寒压低声音对陆沉交代剑匣之事。' },
      { name: '林掌柜', is_user: false, mes: '林掌柜端着茶盘走上二楼，笑着寒暄。' },
      { name: '陆沉', is_user: true, mes: '林掌柜，这壶茶先放着吧，苏姑娘你刚才说剑匣怎么了？' },
    ],
  });
  const storageAdapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });

  const reflectorPromptsByPeer = new Map();
  let subagentPromptCaptured = '';

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const userContent = body.messages?.find(m => m.role === 'user')?.content || '';
      subagentPromptCaptured = userContent;
      // Mode 2 subagent tries to return both the A<->B secret and an off-screen C2 secret
      return createJsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  {
                    summary: '苏清寒将密函藏在青铜剑匣夹层并约定子时取回。',
                    sourceObsIds: ['obs_ab_secret'],
                  },
                  {
                    summary: '陈管事暗中调换了账房印鉴。',
                    sourceObsIds: ['obs_offscreen_chen'],
                  },
                ],
              }),
            },
          },
        ],
      });
    },
  });

  controller.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'always',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-epistemic.local/v1',
      apiKey: 'sk-e2e',
      model: 'mock-model',
    },
  });

  await controller.onChatChanged();
  const ledger = controller.getActiveLedger();

  applyObserverDelta(
    ledger,
    0,
    {
      peerSignals: [
        { id: 'p_su', name: '苏清寒', tier: 'core' },
        { id: 'p_lin', name: '林掌柜', tier: 'recurring' },
        { id: 'p_chen', name: '陈管事', tier: 'recurring' },
      ],
      observations: [
        {
          id: 'obs_ab_secret',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'p_su'],
          fact: '苏清寒将密函藏在青铜剑匣夹层，嘱咐user子时来取。',
        },
        {
          id: 'obs_offscreen_chen',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['p_chen'],
          fact: '陈管事暗中调换了账房印鉴。',
        },
        {
          id: 'obs_public_tea',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'p_su', 'p_lin'],
          fact: '林掌柜给二楼雅间送来新沏的碧螺春。',
        },
      ],
      worldUpdates: {
        sceneState: {
          location: '听雪楼二楼雅间',
          presentPeers: ['user', 'p_su', 'p_lin'],
        },
      },
    },
    { floorFingerprint: computeFingerprint(ctx.chat[0].mes) },
  );

  // 1. Run Dialectic Reflector and inspect per-peer isolated prompts
  const reflRes = await runDialecticReflector({
    ledger,
    currentFloor: 1,
    apiConfig: {
      maxRetries: 0,
      customTransport: async ({ userPrompt }) => {
        const payload = JSON.parse(userPrompt);
        const peerId = payload?.peer?.id;
        reflectorPromptsByPeer.set(peerId, userPrompt);
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  peerId,
                  status: 'no_new_anomaly',
                }),
              },
            },
          ],
        };
      },
    },
  });

  assert.equal(reflRes.ran, true);
  assert.ok(reflectorPromptsByPeer.get('p_su')?.includes('青铜剑匣夹层'), 'p_su Reflector prompt must include A<->B secret');
  assert.ok(
    !reflectorPromptsByPeer.get('p_lin')?.includes('青铜剑匣夹层'),
    'A<->B secret MUST NEVER leak into 林掌柜 (p_lin) Reflector prompt',
  );
  assert.ok(
    !reflectorPromptsByPeer.get('p_lin')?.includes('账房印鉴'),
    'p_chen secret MUST NEVER leak into 林掌柜 (p_lin) Reflector prompt',
  );
  assert.ok(
    reflectorPromptsByPeer.get('p_lin')?.includes('碧螺春'),
    'p_lin Reflector prompt should still receive public floor observation',
  );

  // 2. Run Mode 2 recall via controller.onGenerateInterceptor
  await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');
  assert.ok(subagentPromptCaptured.includes('林掌柜'));
  const dynamicPrompt = prompts.get('arc_ledger_dynamic')?.value || '';
  assert.ok(
    dynamicPrompt.includes('⚠️') && dynamicPrompt.includes('林掌柜') && dynamicPrompt.includes('不知情'),
    `Expected inline ⚠️ epistemic guardrail naming 林掌柜 in @D1, got:\n${dynamicPrompt}`,
  );
  assert.ok(
    !dynamicPrompt.includes('账房印鉴'),
    'Off-screen secret (knownBy: [p_chen]) must be dropped and never enter @D1',
  );
});

test('E2E 4: Full lifecycle resilience — delete-truncate + one-shot undo + refill preserving P0 locks + Branch COW + slot error surfacing', async () => {
  // 4a & 4c: Controller lifecycle with chat_main_1
  const hostA = createMockSTHost({
    chatId: 'chat_resilience_main',
    chat: [
      { name: '苏清寒', is_user: false, mes: '零楼开场：客栈风雪交加。' },
      { name: '陆沉', is_user: true, mes: '一楼回应：我点起炭火。' },
      { name: '苏清寒', is_user: false, mes: '二楼对话：她递来一瓶金疮药。' },
      { name: '陆沉', is_user: true, mes: '三楼回应：我收下药瓶道谢。' },
      { name: '苏清寒', is_user: false, mes: '四楼事件：窗外传来三声竹哨。' },
      { name: '陆沉', is_user: true, mes: '五楼最新输入：我推窗察看夜色。' },
    ],
  });

  const sharedStorage = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
  let failSlots = false;

  const controllerA = createArcLedgerController({
    getContext: () => hostA.ctx,
    storageAdapter: sharedStorage,
    fetchImpl: async (url) => {
      const urlStr = String(url);
      if (failSlots && urlStr.includes('decision-router')) {
        return createJsonResponse({ error: { message: 'router 429 limit' } }, 429);
      }
      if (failSlots && urlStr.includes('embed')) {
        return createJsonResponse({ error: { message: 'embed 502 upstream' } }, 502);
      }
      return createJsonResponse({
        choices: [{ message: { content: JSON.stringify({ items: [] }) } }],
      });
    },
  });

  controllerA.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'auto',
    apiConfig: {
      channel: 'direct',
      baseUrl: 'https://mock-secondary.local/v1',
      apiKey: 'sk-e2e',
      model: 'mock-model',
    },
  });

  await controllerA.onChatChanged();
  const ledgerA = controllerA.getActiveLedger();

  // Archive floors 0..4 (skipping floor 5)
  for (let f = 0; f <= 4; f++) {
    applyObserverDelta(
      ledgerA,
      f,
      {
        peerSignals: f === 0 ? [{ id: 'p_su', name: '苏清寒', tier: 'core', currentMindset: '警惕试探' }] : [],
        observations: [
          {
            id: `obs_f${f}`,
            category: 'event',
            fact: `第${f}楼核心事件记录`,
            knownBy: ['user', 'p_su'],
          },
        ],
      },
      { floorFingerprint: computeFingerprint(hostA.ctx.chat[f].mes) },
    );
  }
  upsertCustomTableSchema(ledgerA, {
    tableId: 'tbl_status',
    name: '状态表',
    primaryKey: 'name',
    columns: [
      { key: 'name', label: '角色', type: 'string', required: true },
      { key: 'note', label: '备注', type: 'string' },
    ],
  });
  upsertCustomTableRow(ledgerA, 'tbl_status', { name: '苏清寒', note: '初始备注' }, { sourceFloor: 1, fromUser: false });

  // Apply P0 global field locks (sourceFloor: null)
  assert.equal(
    setEntityFieldLock(ledgerA, 'peer', 'p_su', 'currentMindset', 'P0锁定心境：暗中护短', { locked: true, sourceFloor: null }),
    true,
  );
  assert.equal(
    setEntityFieldLock(ledgerA, 'customTableRow', { tableId: 'tbl_status', rowKey: '苏清寒' }, 'note', 'P0锁定备注：绝不覆写', { locked: true, sourceFloor: null }),
    true,
  );
  await controllerA.saveActiveLedger({ immediate: true });
  const mainRefSnapshot = JSON.parse(JSON.stringify(hostA.ctx.chatMetadata.arc_ledger_ref));

  // Delete floors 4..5 -> syncWaterlineNow truncates floor 4 and populates one-shot undo
  hostA.ctx.chat.splice(4, 2);
  const delWater = await controllerA.syncWaterlineNow();
  assert.equal(delWater.truncated, true);
  assert.equal(controllerA.getRuntimeStatus().hasDeleteUndo, true);
  assert.equal(ledgerA.observations.some(o => o.id === 'obs_f4'), false);

  // One-shot undo restores floor 4 and clears undoBuffer
  const undone = await controllerA.undoLastDeleteTruncate();
  assert.equal(undone, true);
  assert.equal(controllerA.getRuntimeStatus().hasDeleteUndo, false);
  assert.equal(ledgerA.observations.some(o => o.id === 'obs_f4'), true);
  assert.equal(await controllerA.undoLastDeleteTruncate(), false, 'undo must be strictly one-shot');

  // Edit floor 2 -> dirtyFloors detected -> triggerTruncateRefill(2) -> refill preserves P0 field locks
  hostA.ctx.chat[2].mes = '二楼改写：她递来一柄银色匕首。';
  const editWater = await controllerA.syncWaterlineNow();
  assert.ok(editWater.dirtyFloors.includes(2));

  await controllerA.triggerTruncateRefill(2, { resetLocked: false });
  assert.equal(ledgerA.lastArchivedFloor, 1);
  assert.equal(ledgerA.observations.some(o => o.id === 'obs_f2'), false);
  assert.equal(ledgerA.peers.p_su.currentMindset, 'P0锁定心境：暗中护短');

  // Re-run Observer on refilled floor 2 attempting to overwrite P0 locked fields
  const refillRes = await runObserverBatch({
    ledger: ledgerA,
    chat: hostA.ctx.chat,
    floors: [2],
    apiConfig: {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                frame: 'present',
                peerSignals: [{ id: 'p_su', name: '苏清寒', currentMindset: '意图覆盖的冷漠心境' }],
                observations: [
                  { id: 'obs_f2_refill', category: 'event', fact: '二楼重填：苏清寒递来银色匕首。', knownBy: ['user', 'p_su'] },
                ],
                customTableOps: [
                  { op: 'upsert', tableId: 'tbl_status', row: { name: '苏清寒', note: '意图覆盖的备注' } },
                ],
              }),
            },
          },
        ],
      }),
    },
  });
  assert.deepEqual(refillRes.processedFloors, [2]);
  assert.equal(ledgerA.peers.p_su.currentMindset, 'P0锁定心境：暗中护短', 'P0 peer field lock must survive refill');
  assert.equal(
    ledgerA.customTables.tbl_status.rows.find(r => r.name === '苏清寒')?.note,
    'P0锁定备注：绝不覆写',
    'P0 custom table field lock must survive refill',
  );
  await controllerA.saveActiveLedger({ immediate: true });
  const mainFinalRef = JSON.parse(JSON.stringify(hostA.ctx.chatMetadata.arc_ledger_ref));

  // 4b: Branch Copy-on-Write in a branched chat inheriting mainFinalRef
  const hostBranch = createMockSTHost({
    chatId: 'chat_resilience_branch_2',
    chatMetadata: {
      arc_ledger_ref: JSON.parse(JSON.stringify(mainFinalRef)),
    },
    chat: [
      ...hostA.ctx.chat,
      { name: '陆沉', is_user: true, mes: '分支新增：去往城北。' },
    ],
  });

  const controllerBranch = createArcLedgerController({
    getContext: () => hostBranch.ctx,
    storageAdapter: sharedStorage,
  });
  await controllerBranch.onChatChanged();
  const branchLedger = controllerBranch.getActiveLedger();
  assert.notEqual(branchLedger.ledgerId, ledgerA.ledgerId, 'Branch COW must allocate a new ledgerId');
  assert.equal(branchLedger.boundChatId, 'chat_resilience_branch_2');

  applyObserverDelta(
    branchLedger,
    3,
    { observations: [{ id: 'obs_branch_only', category: 'event', fact: '仅分支线发生的城北事件。', knownBy: ['user'] }] },
    { floorFingerprint: computeFingerprint(hostBranch.ctx.chat[3].mes) },
  );
  await controllerBranch.saveActiveLedger({ immediate: true });

  // Verify original main chat's persisted ledger is completely isolated from branch writes
  const reloadedMain = await sharedStorage.loadLedger(mainFinalRef, 'chat_resilience_main');
  assert.equal(reloadedMain.status, 'ok');
  assert.equal(
    reloadedMain.ledger.observations.some(o => o.id === 'obs_branch_only'),
    false,
    'Branch COW write must NOT pollute original chat ledger',
  );
  assert.ok(mainRefSnapshot.ledgerId === mainFinalRef.ledgerId);

  // 4c: Visible error surfacing from Decision Router & Embedding slots (+ strictHaltOnError)
  failSlots = true;
  controllerA.updateSettings({
    decisionRouterConfig: {
      enabled: true,
      baseUrl: 'https://decision-router.local/v1',
      apiKey: 'sk-router',
      model: 'gemini-decision-1',
      timeoutMs: 500,
      strictHaltOnError: false,
    },
    embeddingRecallConfig: {
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://embed.local/v1',
      apiKey: 'sk-embed',
      model: 'text-embedding-3-small',
      timeoutMs: 500,
      strictHaltOnError: false,
    },
  });

  let abortedNonStrict = false;
  await controllerA.onGenerateInterceptor(hostA.ctx.chat, 32000, v => { abortedNonStrict = Boolean(v); }, 'normal');
  assert.equal(abortedNonStrict, false);

  // Trigger embedding slot error through read tool / embedding recall path as well
  const subErrorsBefore = controllerA.getVisibleErrors();
  assert.ok(
    subErrorsBefore.some(e => e.slot === 'decision_router' && e.httpStatus === 429),
    'Decision Router 429 must surface in getVisibleErrors()',
  );

  // Also verify Embedding 502 surfaces when subagent triggers search_ledger on a populated embeddingIndex
  ledgerA.embeddingIndex = {
    obs_f0: { vec: [0.25, 0.75], textHash: 'h_f0' },
  };
  await controllerA.saveActiveLedger({ immediate: true });
  controllerA.updateSettings({ subagentGateMode: 'always' });
  let subagentTurn = 0;
  const subagentMockController = createArcLedgerController({
    getContext: () => hostA.ctx,
    storageAdapter: sharedStorage,
    fetchImpl: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('embed')) {
        return createJsonResponse({ error: { message: 'embed 502 upstream' } }, 502);
      }
      if (urlStr.includes('decision-router')) {
        return createJsonResponse({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ trigger_deep_recall: true, scene_changed: false }) }] } }],
        });
      }
      subagentTurn += 1;
      if (subagentTurn === 1) {
        return createJsonResponse({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'tc_1',
                    type: 'function',
                    function: {
                      name: 'search_ledger',
                      arguments: JSON.stringify({ query: '匕首' }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      }
      return createJsonResponse({
        choices: [{ message: { content: JSON.stringify({ items: [] }) } }],
      });
    },
  });
  subagentMockController.updateSettings({
    readMode: 'hybrid_subagent',
    subagentGateMode: 'always',
    apiConfig: { channel: 'direct', baseUrl: 'https://mock-secondary.local/v1', apiKey: 'sk-e2e', model: 'mock-model' },
    decisionRouterConfig: { enabled: true, baseUrl: 'https://decision-router.local/v1', apiKey: 'sk-r', model: 'gemini-decision-1', strictHaltOnError: false },
    embeddingRecallConfig: { enabled: true, provider: 'openai', baseUrl: 'https://embed.local/v1', apiKey: 'sk-e', model: 'text-embedding-3-small', strictHaltOnError: false },
  });
  await subagentMockController.onChatChanged();
  await subagentMockController.onGenerateInterceptor(hostA.ctx.chat, 32000, () => {}, 'normal');
  const embedErrors = subagentMockController.getVisibleErrors();
  assert.ok(
    embedErrors.some(e => e.slot === 'embedding_recall' && e.httpStatus === 502),
    'Embedding Recall 502 must surface in getVisibleErrors()',
  );

  // Strict halt on Decision Router failure -> calls abort(true)
  controllerA.updateSettings({
    subagentGateMode: 'auto',
    decisionRouterConfig: {
      enabled: true,
      baseUrl: 'https://decision-router.local/v1',
      apiKey: 'sk-router',
      model: 'gemini-decision-1',
      timeoutMs: 500,
      strictHaltOnError: true,
    },
  });
  let abortedStrict = false;
  await controllerA.onGenerateInterceptor(hostA.ctx.chat, 32000, v => { abortedStrict = Boolean(v); }, 'normal');
  assert.equal(abortedStrict, true, 'strictHaltOnError: true must call abort(true)');
  assert.equal(controllerA.getRuntimeStatus().state, 'error');
});
