import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDGET_PRESETS,
  compileStaticPrefixSnapshot,
  getOrRefreshStaticPrefix,
  compileDynamicInjection,
} from '../src/compiler.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';
import { estimateTokens } from '../src/local-search.js';

function buildRichLedger() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_v2_comp', boundChatId: 'chat_1' });

  // Peers: 2 active core/recurring, 1 dormant
  ledger.peers.p_su = {
    id: 'p_su',
    name: '苏清寒',
    aliases: ['清寒'],
    tier: 'core',
    status: 'active',
    mergedInto: null,
    factionIds: ['fac_sword'],
    currentLocationId: 'loc_inn',
    sourceFloor: 1,
    lastSeenFloor: 18,
    mentionCount: 10,
    interactionCount: 8,
    summary: '冷面女剑客，外冷内热',
    currentMindset: '表面克制，实则惦记旧约',
    epistemicNotes: [{ id: 'epn_1', text: '不知青霜剑已断', sourceFloor: 4 }],
  };
  ledger.peers.p_lin = {
    id: 'p_lin',
    name: '林无咎',
    aliases: [],
    tier: 'recurring',
    status: 'active',
    mergedInto: null,
    factionIds: ['fac_guild'],
    currentLocationId: 'loc_inn',
    sourceFloor: 2,
    lastSeenFloor: 18,
    mentionCount: 5,
    interactionCount: 4,
    summary: '情报贩子，擅长易容',
    currentMindset: '权衡利弊，待价而沽',
    epistemicNotes: [],
  };
  ledger.peers.p_old = {
    id: 'p_old',
    name: '陈老铁',
    aliases: ['老陈'],
    tier: 'recurring',
    status: 'dormant',
    mergedInto: null,
    factionIds: [],
    currentLocationId: 'loc_smith',
    sourceFloor: 1,
    lastSeenFloor: 2,
    mentionCount: 2,
    interactionCount: 2,
    summary: 'Retired blacksmith with lots of verbose backstory that should fold to 1 line',
    currentMindset: '沉睡中不应展开长文',
    epistemicNotes: [],
  };
  ledger.peers.p_old2 = {
    id: 'p_old2',
    name: '周药师',
    aliases: [],
    tier: 'core',
    status: 'dormant',
    mergedInto: null,
    factionIds: [],
    currentLocationId: 'loc_med',
    sourceFloor: 1,
    lastSeenFloor: 3,
    mentionCount: 2,
    interactionCount: 2,
    summary: 'Herbalist who went away long ago',
    currentMindset: '休眠中',
    epistemicNotes: [],
  };

  // Directed relations: user->p_su, p_su->user, p_su->p_lin
  ledger.relations = [
    {
      id: 'rel_user_su',
      fromId: 'user',
      toId: 'p_su',
      label: '生死托付',
      surfaceAttitude: '客气疏离',
      innerAttitude: '暗自信任',
      emotionalArc: '从戒备转向默契',
      openKnots: [
        { id: 'knot_1', desc: '雨夜未竟的解释', intensity: 'high', sinceFloor: 3, status: 'open' },
      ],
      secretsWithheld: ['玉佩半块藏在袖底'],
      debtsAndPromises: ['护送至北境'],
      sharedHabits: [
        {
          id: 'hab_tea',
          cue: '沉默对坐递茶',
          behavior: '会先用指节轻叩杯沿再接过',
          evidenceFloors: [2, 5],
          cooldownFloors: 6,
          lastTriggeredFloor: 5,
        },
      ],
    },
    {
      id: 'rel_su_lin',
      fromId: 'p_su',
      toId: 'p_lin',
      label: '相互提防',
      surfaceAttitude: '冷淡配合',
      innerAttitude: '怀疑其另有买主',
      emotionalArc: '暂时的同盟',
      openKnots: [],
      secretsWithheld: ['林无咎暗中扣留了密信'],
      debtsAndPromises: [],
      sharedHabits: [],
    },
  ];

  // Epochs
  ledger.epochs = [
    {
      id: 'ep_1',
      title: '第一章：雪夜同行',
      startFloor: 0,
      endFloor: 3,
      summary: '众人在破庙避雪并结成临时同盟。',
      keyTurns: ['破庙定约'],
      consequences: ['苏清寒交出半块令箭'],
      foldedObservationIds: ['obs_0'],
    },
  ];

  // Observations: out-of-window (floor 4), in-window ordinary (floor 15), in-window pinned (floor 16), archived (floor 0)
  ledger.observations = [
    {
      id: 'obs_0',
      sourceFloor: 0,
      storyTime: '寒冬初夜',
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'p_su'],
      fact: '破庙避雪（已折叠进篇章）',
      claims: [],
      verifiedQuotes: [],
      priority: 'normal',
      pinned: false,
      archived: true,
    },
    {
      id: 'obs_4',
      sourceFloor: 4,
      storyTime: '三日后黄昏',
      frame: 'present',
      category: 'pledge',
      visibility: 'spoken',
      knownBy: ['user', 'p_su'],
      fact: '苏清寒在渡口立下赴北境之约',
      claims: [{ speaker: 'p_su', claim: '若三日不归便毁约' }],
      verifiedQuotes: [
        { speaker: 'p_su', text: '过河之后，前尘两清。', verified: true, floor: 4 },
        { speaker: 'p_su', text: '虚假未核验台词不应注入。', verified: false, floor: 4 },
      ],
      priority: 'high',
      pinned: false,
      archived: false,
    },
    {
      id: 'obs_15',
      sourceFloor: 15,
      storyTime: '昨夜',
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'p_su'],
      fact: '普通滑窗内近期事件十五楼',
      claims: [],
      verifiedQuotes: [],
      priority: 'normal',
      pinned: false,
      archived: false,
    },
    {
      id: 'obs_16_pin',
      sourceFloor: 16,
      storyTime: '今晨',
      frame: 'present',
      category: 'revelation',
      visibility: 'private_to_subset',
      knownBy: ['user', 'p_su'],
      fact: '置顶核心秘密十六楼',
      claims: [],
      verifiedQuotes: [{ speaker: 'p_su', text: '这把钥匙不能落入林无咎手里。', verified: true, floor: 16 }],
      priority: 'high',
      pinned: true,
      archived: false,
    },
  ];

  ledger.threads = [
    {
      id: 'th_armed',
      type: 'promise',
      title: '北境密信交接',
      detail: '需在子时前将密信交予接头人',
      involvedPeers: ['user', 'p_su'],
      knownBy: ['user', 'p_su'],
      triggerCues: ['子时', '密信'],
      status: 'armed',
      createdFloor: 4,
      sourceFloor: 4,
      updatedFloor: 16,
    },
    {
      id: 'th_resolved',
      type: 'plot_mystery',
      title: '已解决的旧案',
      detail: '已经结束的线索不应出现在开放线程',
      involvedPeers: ['user'],
      knownBy: ['user'],
      triggerCues: [],
      status: 'resolved',
      createdFloor: 1,
      sourceFloor: 1,
      updatedFloor: 5,
      resolvedFloor: 5,
    },
  ];

  ledger.worldState = {
    sceneState: {
      storyTime: '第18天夜·亥时',
      location: 'VOLATILE_SCENE_TAVERN_18',
      presentPeers: ['p_su', 'p_lin'],
      atmosphere: '剑拔弩张的雨夜客栈',
      ongoingActivity: '正在对峙试探',
      sourceFloor: 18,
    },
    locations: [{ id: 'loc_inn', name: '听风客栈', status: '戒严中' }],
    factions: [{ id: 'fac_sword', name: '雪山剑派', stance: '中立' }],
    items: [{ id: 'item_blade', name: '残雪剑', owner: 'p_su', secrets: '剑柄刻有暗纹' }],
  };

  ledger.disabledBuiltins = ['items'];
  ledger.lastArchivedFloor = 18;

  return ledger;
}

describe('ArcLedger v2 Compiler — Frozen Static Prefix & @D1 Dynamic Injection', () => {
  it('defines BUDGET_PRESETS with exact light/standard/deep_sandbox tiers', () => {
    assert.deepEqual(BUDGET_PRESETS, {
      light: 6000,
      standard: 18000,
      deep_sandbox: 45000,
    });
  });

  it('getOrRefreshStaticPrefix builds snapshot with out-of-window obs, excludes sceneState, and stays byte-identical on reuse', () => {
    const ledger = buildRichLedger();

    const first = getOrRefreshStaticPrefix(ledger, { budgetPreset: 'standard', recentWindow: 12 });
    assert.equal(first.rebuilt, true);
    assert.equal(first.snapshot.checkpointFloor, 18);
    assert.equal(first.snapshot.reusedTurns, 0);
    assert.equal(first.snapshot.tokenEstimate, estimateTokens(first.snapshot.text));

    // Must include epoch, out-of-window observation (floor 4 <= cutoff 6), verified quote, claim, knownBy, pinned floor 16
    assert.ok(first.snapshot.text.includes('第一章：雪夜同行'));
    assert.ok(first.snapshot.text.includes('苏清寒在渡口立下赴北境之约'));
    assert.ok(first.snapshot.text.includes('过河之后，前尘两清。'));
    assert.ok(!first.snapshot.text.includes('虚假未核验台词不应注入。'));
    assert.ok(first.snapshot.text.includes('若三日不归便毁约'));
    assert.ok(first.snapshot.text.includes('置顶核心秘密十六楼'));

    // Must omit ordinary in-window observation (floor 15 > cutoff 6) and archived obs_0 from active obs section
    assert.ok(!first.snapshot.text.includes('普通滑窗内近期事件十五楼'));
    assert.ok(!first.snapshot.text.includes('破庙避雪（已折叠进篇章）'));

    // Must include directed relations (user<->peer & peer<->peer) and respect disabledBuiltins ('items')
    assert.ok(first.snapshot.text.includes('暗自信任'));
    assert.ok(first.snapshot.text.includes('林无咎暗中扣留了密信'));
    assert.ok(first.snapshot.text.includes('听风客栈'));
    assert.ok(!first.snapshot.text.includes('残雪剑'));

    // Must NEVER include volatile worldState.sceneState
    assert.ok(!first.snapshot.text.includes('VOLATILE_SCENE_TAVERN_18'));
    assert.ok(!first.snapshot.text.includes('剑拔弩张的雨夜客栈'));

    const savedText = first.snapshot.text;

    // Advance archived floor & mutate volatile sceneState -> static prefix MUST stay byte-identical
    applyObserverDelta(
      ledger,
      19,
      {
        observations: [
          {
            id: 'obs_19_delta',
            frame: 'present',
            fact: '黑衣人破窗而入十九楼增量',
            knownBy: ['user', 'p_su', 'p_lin'],
            priority: 'high',
          },
        ],
        worldUpdates: {
          sceneState: {
            location: 'VOLATILE_SCENE_ROOFTOP_19',
            atmosphere: '屋顶狂风呼啸',
          },
        },
      },
      { floorFingerprint: { len: 20, hash: 'h19' }, swipeId: 0 },
    );

    const second = getOrRefreshStaticPrefix(ledger, { budgetPreset: 'standard' });
    assert.equal(second.rebuilt, false);
    assert.equal(second.snapshot.text, savedText);
    assert.equal(second.snapshot.reusedTurns, 1);
    assert.equal(second.snapshot.checkpointFloor, 18);

    // forceRefresh rebuilds and resets reusedTurns
    const refreshed = getOrRefreshStaticPrefix(ledger, { forceRefresh: true });
    assert.equal(refreshed.rebuilt, true);
    assert.equal(refreshed.snapshot.reusedTurns, 0);
    assert.equal(refreshed.snapshot.checkpointFloor, 19);
  });

  it('compileDynamicInjection includes sceneState + post-checkpoint delta in @D1 header and enforces Mode 1 <= 4 cap + habit gate', () => {
    const ledger = buildRichLedger();
    // Add extra threads & knots so Mode 1 has > 4 total candidates
    ledger.threads.push(
      {
        id: 'th_2',
        type: 'plot_mystery',
        title: '失踪的玉佩线索二',
        detail: '需要查验客栈账房',
        involvedPeers: ['user', 'p_su'],
        knownBy: ['user', 'p_su'],
        triggerCues: ['玉佩', '客栈'],
        status: 'open',
      },
      {
        id: 'th_3',
        type: 'promise',
        title: '药铺取药约定三',
        detail: '城南药铺尚未关门',
        involvedPeers: ['user', 'p_su'],
        knownBy: ['user', 'p_su'],
        triggerCues: ['药铺'],
        status: 'open',
      },
      {
        id: 'th_4',
        type: 'plot_mystery',
        title: '第四条线程',
        detail: '城外驿站信号',
        involvedPeers: ['user', 'p_su'],
        knownBy: ['user', 'p_su'],
        triggerCues: ['驿站'],
        status: 'open',
      },
    );
    ledger.relations[0].openKnots.push(
      { id: 'knot_2', desc: '心结二：怀疑身份', intensity: 'high', sinceFloor: 5, status: 'open' },
    );
    // Add habits: one with < 2 evidence (blocked), one on cooldown (blocked), one eligible (passes!)
    ledger.relations[0].sharedHabits = [
      {
        id: 'hab_single_ev',
        cue: '递茶',
        behavior: '单次证据不应触发',
        evidenceFloors: [10],
        cooldownFloors: 2,
        lastTriggeredFloor: 1,
      },
      {
        id: 'hab_cooldown',
        cue: '递茶',
        behavior: '冷却未到不应触发',
        evidenceFloors: [2, 17],
        cooldownFloors: 8,
        lastTriggeredFloor: 17,
      },
      {
        id: 'hab_eligible',
        cue: '递茶',
        behavior: '先用指节轻叩杯沿再接过',
        evidenceFloors: [2, 5],
        cooldownFloors: 6,
        lastTriggeredFloor: 5,
      },
    ];

    // Freeze snapshot at checkpointFloor = 18
    getOrRefreshStaticPrefix(ledger);

    // Post-checkpoint observation at floor 19
    applyObserverDelta(
      ledger,
      19,
      {
        observations: [
          {
            id: 'obs_19',
            frame: 'present',
            fact: '黑衣人破窗而入夺走木匣',
            knownBy: ['user', 'p_su'],
            priority: 'high',
          },
        ],
        worldUpdates: {
          sceneState: {
            location: '客栈二楼走廊',
            atmosphere: '火光摇曳',
          },
        },
      },
      { floorFingerprint: { len: 10, hash: 'h19' }, swipeId: 0 },
    );

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '我默默给他递茶，同时留心子时密信和玉佩的事',
      currentChatLength: 21, // currentFloor = 20 -> 20 - 5 = 15 >= 6 (hab_eligible off cooldown; 20 - 17 = 3 < 8 hab_cooldown blocked)
      mode: 'pure_wide_prefix',
      mvuMirror: {
        recentDeltas: [{ formatted: 'affection.p_su: 40 -> 45 (+5)' }],
      },
    });

    // Header must contain sceneState, post-checkpoint delta, and MVU recent delta
    assert.ok(dyn.text.includes('客栈二楼走廊'));
    assert.ok(dyn.text.includes('黑衣人破窗而入夺走木匣'));
    assert.ok(dyn.text.includes('affection.p_su: 40 -> 45 (+5)'));
    assert.equal(dyn.deltaCount, 1);

    // Anti-recitation instruction present
    assert.ok(dyn.text.includes('以下为幕后事实与情绪参考，请自然融入语气与细节，切勿一次罗列全部记忆'));

    // Hard cap <= 4 briefing items in Mode 1 (header delta NEVER counts against cap)
    assert.ok(dyn.briefingCount <= 4, `Expected briefingCount <= 4, got ${dyn.briefingCount}`);
    assert.ok(dyn.briefingCount >= 1);

    // Habit gate: blocked habits MUST NOT appear; eligible habit CAN appear
    assert.ok(!dyn.text.includes('单次证据不应触发'));
    assert.ok(!dyn.text.includes('冷却未到不应触发'));
    assert.ok(dyn.text.includes('先用指节轻叩杯沿再接过'));
    assert.equal(dyn.tokenEstimate, estimateTokens(dyn.text));
  });

  it('MVU column dedup skips columns in mvuTrackedKeys inside static prefix custom tables', () => {
    const ledger = buildRichLedger();
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_status',
      name: '随身状态表',
      primaryKey: 'char_name',
      columns: [
        { key: 'char_name', label: '角色', type: 'string', required: true },
        { key: 'gold', label: '金币', type: 'number' },
        { key: '体力值', label: '体力', type: 'number' },
        { key: 'title_badge', label: '称号', type: 'string' },
      ],
      injectInPrefix: true,
    });
    upsertCustomTableRow(
      ledger,
      'tbl_status',
      { char_name: '主角', gold: 999, '体力值': 88, title_badge: '北境行者' },
      { sourceFloor: null, fromUser: true },
    );

    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_hidden',
      name: '后台隐藏表',
      primaryKey: 'k',
      columns: [{ key: 'k', label: '键' }, { key: 'v', label: '值' }],
      injectInPrefix: false,
    });
    upsertCustomTableRow(
      ledger,
      'tbl_hidden',
      { k: 'hidden_secret_key', v: 'SHOULD_NOT_INJECT' },
      { sourceFloor: null, fromUser: true },
    );

    ledger.mvuMirror.trackedKeys = ['resources.gold', '体力'];

    const snap = compileStaticPrefixSnapshot(ledger, {
      budgetPreset: 'standard',
      mvuTrackedKeys: ['resources.gold', '体力'],
    });

    assert.ok(snap.text.includes('随身状态表'));
    assert.ok(snap.text.includes('北境行者'));
    // Tracked by key leaf ('resources.gold' -> gold) and by label ('体力') MUST be skipped
    assert.ok(!snap.text.includes('金币:999'));
    assert.ok(!snap.text.includes('999'));
    assert.ok(!snap.text.includes('体力:88'));
    assert.ok(!snap.text.includes('88'));
    // injectInPrefix: false table MUST NOT appear
    assert.ok(!snap.text.includes('SHOULD_NOT_INJECT'));
  });

  it('Mode 2 compileDynamicInjection enforces <= 5 briefing cap on 8 items while preserving inline ⚠️ epistemic warnings', () => {
    const ledger = buildRichLedger();
    const incomingItems = Array.from({ length: 8 }, (_, idx) => ({
      id: `ret_${idx + 1}`,
      type: 'recall',
      title: `线索#${idx + 1}`,
      content: `第${idx + 1}条子代理检索记忆片段`,
      epistemicWarning: idx < 3 ? `⚠️ 仅[user, 苏清寒]知晓，[林无咎]不知情（#${idx + 1}）` : '',
    }));

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '测试第二模式',
      currentChatLength: 20,
      mode: 'hybrid_subagent',
      subagentBriefing: { items: incomingItems },
    });

    assert.equal(dyn.briefingCount, 5);
    assert.ok(dyn.text.includes('第1条子代理检索记忆片段'));
    assert.ok(dyn.text.includes('第5条子代理检索记忆片段'));
    assert.ok(!dyn.text.includes('第6条子代理检索记忆片段'));
    assert.ok(!dyn.text.includes('第8条子代理检索记忆片段'));
    // Epistemic warnings preserved inline on kept items without eating extra slots
    assert.ok(dyn.text.includes('⚠️ 仅[user, 苏清寒]知晓，[林无咎]不知情（#1）'));
    assert.ok(dyn.text.includes('⚠️ 仅[user, 苏清寒]知晓，[林无咎]不知情（#3）'));

    // Also verify native_main_tools respects the same <= 5 cap
    const dynTools = compileDynamicInjection({
      ledger,
      latestUserText: '测试原生工具模式',
      currentChatLength: 20,
      mode: 'native_main_tools',
      subagentBriefing: { items: incomingItems },
    });
    assert.equal(dynTools.briefingCount, 5);

    // String items (> 5) and trailing strings after objects MUST also obey <= 5 cap
    const stringItems = Array.from({ length: 8 }, (_, idx) => `纯文本简报条目#${idx + 1}`);
    const dynStrings = compileDynamicInjection({
      ledger,
      latestUserText: '测试纯文本简报',
      currentChatLength: 20,
      mode: 'hybrid_subagent',
      subagentBriefing: { items: stringItems },
    });
    assert.equal(dynStrings.briefingCount, 5);
    assert.ok(dynStrings.text.includes('纯文本简报条目#5'));
    assert.ok(!dynStrings.text.includes('纯文本简报条目#6'));
    assert.ok(!dynStrings.text.includes('纯文本简报条目#8'));

    const mixedItems = [
      ...incomingItems.slice(0, 4),
      '第5条字符串条目',
      '第6条越界字符串条目',
      '第7条越界字符串条目',
    ];
    const dynMixed = compileDynamicInjection({
      ledger,
      latestUserText: '测试混合简报',
      currentChatLength: 20,
      mode: 'hybrid_subagent',
      subagentBriefing: { items: mixedItems },
    });
    assert.equal(dynMixed.briefingCount, 5);
    assert.ok(dynMixed.text.includes('第5条字符串条目'));
    assert.ok(!dynMixed.text.includes('第6条越界字符串条目'));
  });

  it('folds dormant peers into a compact 1-line index and enforces strict budgetTokens trimming', () => {
    const ledger = buildRichLedger();

    // Add many large observations & threads to stress budget trimming
    for (let i = 0; i < 30; i++) {
      ledger.observations.push({
        id: `obs_bulk_${i}`,
        sourceFloor: 1,
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: `第${i}条冗长历史观察记录用于测试严格预算截断能力，包含大量背景描述文本以确保超出极小预算限制。`,
        claims: [],
        verifiedQuotes: [],
        priority: 'normal',
        pinned: false,
        archived: false,
      });
    }

    const fullSnap = compileStaticPrefixSnapshot(ledger, { budgetPreset: 'standard', recentWindow: 12 });
    const dormantLine = fullSnap.text
      .split('\n')
      .find(line => line.includes('陈老铁') && line.includes('周药师'));
    assert.ok(dormantLine, 'Expected both dormant peers folded into a single compact index line');
    assert.ok(!fullSnap.text.includes('Retired blacksmith with lots of verbose backstory'));
    assert.ok(!fullSnap.text.includes('沉睡中不应展开长文'));

    // Strict budget trimming with tiny budget
    const tightBudget = 350;
    const tightSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: tightBudget, recentWindow: 12 });
    assert.ok(
      tightSnap.tokenEstimate <= tightBudget,
      `Expected tokenEstimate (${tightSnap.tokenEstimate}) <= ${tightBudget}`,
    );
    assert.equal(tightSnap.tokenEstimate, estimateTokens(tightSnap.text));
    // Priority 1 (Epochs) preserved even when lower priorities are trimmed
    assert.ok(tightSnap.text.includes('第一章：雪夜同行'));
  });
});
