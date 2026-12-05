/**
 * ArcLedger v0.5.2 — Graded Stress Test & Feasibility Verification Suite (L1 ~ L4)
 * Run via:
 *   node d:\str\st-arc-ledger\tests\run-stress-tests.mjs
 * Optional Live Secondary LLM test:
 *   $env:ARC_API_URL="..."; $env:ARC_API_KEY="..."; $env:ARC_MODEL="..."; node d:\str\st-arc-ledger\tests\run-stress-tests.mjs
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  ensureBranchKey,
  computeChangeRatio,
  isOpInvalidatedByEdit,
  annotateMessagesForExtraction,
  verifyAndResolveQuotes,
} from '../src/message-key.js';
import {
  createEmptyLedgerStore,
  buildVisiblePath,
  foldState,
  gcOrphanOps,
} from '../src/fold-engine.js';
import { compileMemoryPrompts } from '../src/compiler.js';
import {
  parseRobustJson,
  runBootstrapAgent,
  runArchivistAgent,
  runRetrieverAgent,
  evaluateMemoryProbes,
} from '../src/llm-agents.js';
import {
  detectMVUEnvironment,
  validateMvuBindings,
  computeMvuDeltas,
} from '../src/mvu-bridge.js';
import { runMaintenancePass, revokeMaintenanceBatch } from '../src/maintenance.js';

const report = {
  startedAt: new Date().toISOString(),
  levels: [],
  summary: { totalChecks: 0, passedChecks: 0, failedChecks: 0 },
};

function recordCheck(levelObj, name, passed, metrics = '') {
  report.summary.totalChecks++;
  if (passed) report.summary.passedChecks++;
  else report.summary.failedChecks++;
  levelObj.checks.push({ name, passed, metrics });
  const icon = passed ? '✅' : '❌';
  console.log(`  ${icon} ${name}${metrics ? `  [${metrics}]` : ''}`);
}

/* ============================================================================
 * LEVEL 1: 基础全自动闭环与精细防错级 (~18 楼)
 * 验证：多开场白延迟引导、短句防碰撞、15%错字容差、句标号100%真原话与假原话拦截、伏笔闭环、习惯2次证据+冷却门控
 * ========================================================================== */
async function runLevel1() {
  console.log('\n🟢 [Level 1] 基础闭环级压测（短句防撞 · 错字容差 · 原话打假 · 伏笔闭环 · 习惯冷却）');
  const lvl = { level: 'L1', title: '基础全自动闭环与精细防错级', checks: [] };
  const store = createEmptyLedgerStore('romance');

  // 0楼双开场白：Swipe #0 现代校园 vs Swipe #1 古风破庙。玩家切到 Swipe #1 后发送第 1 楼
  const chat = [
    {
      name: '苏清寒',
      is_user: false,
      swipe_id: 1, // 玩家选定了第2个开场白！
      swipes: [
        '教室窗外蝉鸣阵阵，同桌苏清寒把笔记本推到你面前：“下节课抽查默写。”',
        '荒山破庙外暴雨倾盆，苏清寒按剑立于门畔，冷声道：“风大雨急，你守西侧，莫要越界。”',
      ],
    },
    { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['我点点头退到西侧生火，把烘热的干粮递给她。'] },
    {
      name: '苏清寒',
      is_user: false,
      swipe_id: 0,
      swipes: ['她指尖微顿，遇到突发雷声时下意识攥紧了衣袖。她接过干粮低声道：“等雨停了，我陪你去临安城买那把旧琴，算还你这顿饭。”话音未落，庙外忽然掠过一道黑影，她未来得及细看那枚遗落的青铜令牌。'],
    },
    { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['嗯。'] },
    { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['夜深风寒，她把篝火拨亮了几分。'] },
    { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['嗯。'] }, // 与第3楼一模一样的短句！
  ];

  const path0 = buildVisiblePath(chat);

  // Check 1.1: Lazy Bootstrap locks onto Swipe #1 (破庙), NOT Swipe #0 (教室)
  const bootRes = await runBootstrapAgent({
    charName: '苏清寒',
    userName: '陆沉',
    charDescription: '外冷内热的剑客',
    openingGreeting: path0[0].cleanText,
    apiConfig: {
      customTransport: async ({ userPrompt }) => {
        const payload = JSON.parse(userPrompt);
        assert.ok(payload.openingGreeting.includes('荒山破庙'), 'Bootstrap 必须读取当前选定的 Swipe #1 开场白');
        return JSON.stringify({
          template_id: 'romance',
          characters: [{
            id: 'char_su',
            name: '苏清寒',
            aliases: ['清寒'],
            in_scene: true,
            mask: '清冷戒备',
            desire: '渴望同行却习惯独来独往',
            shared_dynamics: ['共处破庙分守东西两侧的默契'],
            stages: [{ label: '雨夜初遇', from_event: 'evt_boot_1', summary: '破庙避雨守界' }],
          }],
          new_events: [{
            id: 'evt_boot_1',
            category: '情感互动',
            summary: '暴雨夜于荒山破庙初遇，约定分守东西两侧避雨。',
            actors: ['苏清寒', '陆沉'],
            known_by: ['苏清寒', '陆沉'],
            importance: 4,
            pinned: true,
            from_bootstrap: true,
            cues: { entities: ['荒山破庙'], motifs: ['初遇戒备'] },
          }],
        });
      },
    },
  });
  store.bootstrapOp = bootRes.parsed;
  store.bootstrapped = true;
  recordCheck(lvl, 'L1.1 多开场白延迟引导（锁定选定的古风破庙线，零串戏）', path0[0].cleanText.includes('荒山破庙'));

  // Check 1.2: Duplicate short replies ("嗯。") get distinct collision-free branchUids
  const uidFloor3 = path0[3].branchUid;
  const uidFloor5 = path0[5].branchUid;
  recordCheck(
    lvl,
    'L1.2 重复短句防碰撞（两次发送完全相同的“嗯。”主键独立）',
    uidFloor3 !== uidFloor5 && path0[3].contentHash === path0[5].contentHash,
    `${uidFloor3} !== ${uidFloor5}`,
  );

  // Check 1.3: Sentence-ref verbatim quote extraction + hallucinated quote rejection
  const { sentenceMap } = annotateMessagesForExtraction([path0[2]]);
  const pathMap = new Map([[path0[2].branchUid, path0[2]]]);
  const quoteTest = verifyAndResolveQuotes(
    [
      'M0.S2', // 真实第2句
      { branchUid: path0[2].branchUid, text: '我发誓这辈子绝不负你半步！' }, // 伪造假原话！
    ],
    sentenceMap,
    pathMap,
  );
  const exactExpected = '她接过干粮低声道：“等雨停了，我陪你去临安城买那把旧琴，算还你这顿饭。”';
  recordCheck(
    lvl,
    'L1.3 句号索引 [M0.S2] 100% 逐字保真切取 & 编造假原话强拦截',
    quoteTest.verifiedQuotes.length === 1 &&
      quoteTest.verifiedQuotes[0].text === exactExpected &&
      quoteTest.rejectedCount === 1,
    `保真通过=1, 拦截假原话=${quoteTest.rejectedCount}`,
  );

  // Extract Floor 2 via Archivist (creates promise + mystery token thread + 1st habit occurrence)
  const op2 = await runArchivistAgent({
    itemsToExtract: [path0[1], path0[2]],
    state: foldState(path0, store),
    store,
    nextEventSeq: 2,
    apiConfig: {
      customTransport: async () => JSON.stringify({
        new_events: [{
          id: 'evt_2',
          category: '约定契约',
          when: '暴雨夜',
          where: '破庙',
          actors: ['苏清寒', '陆沉'],
          known_by: ['苏清寒', '陆沉'],
          summary: '苏清寒收下烘热的干粮，承诺雨停后陪陆沉去临安买旧琴，同时庙外黑影遗落青铜令牌。',
          quote_refs: ['M1.S2'],
          cues: { entities: ['临安旧琴', '青铜令牌'], motifs: ['口嫌体正直', '立下约定'] },
          importance: 5,
        }],
        new_threads: [{
          id: 'th_token',
          kind: 'unfinished_action',
          owners: ['苏清寒', '陆沉'],
          opened_by: 'evt_2',
          importance: 4,
          context: '庙外黑影遗落一枚青铜令牌，因夜黑雨急尚未拾起细看',
          resolve_condition: '天亮雨停或检查庙门外地面时',
        }],
        characters: [{
          id: 'char_su',
          name: '苏清寒',
          new_stage: { label: '暗记恩情', from_event: 'evt_2', summary: '收下干粮立下买琴之约' },
          habits: [{ id: 'hab_sleeve', stimulus: '突发惊雷或受惊', behavior: '下意识攥紧衣袖', evidence_event_id: 'evt_2' }],
        }],
      }),
    },
  });
  store.ops[path0[2].branchUid] = { ...op2, createdAt: Date.now(), baseCleanText: path0[2].cleanText };

  // Check 1.4: Minor typo edit (<15%) keeps op valid; major plot rewrite (>15%) invalidates op
  const slightTypoText = path0[2].cleanText.replace('指尖微顿，', '指尖微微一顿，');
  const majorRewriteText = '她拔剑砍碎了篝火，头也不回地冲进了暴雨之中再未回头。';
  const typoInvalidated = isOpInvalidatedByEdit(store.ops[path0[2].branchUid], slightTypoText, 0.15);
  const rewriteInvalidated = isOpInvalidatedByEdit(store.ops[path0[2].branchUid], majorRewriteText, 0.15);
  recordCheck(
    lvl,
    'L1.4 编辑距离门控（改错字 <15% 保留记忆，重写剧情 >15% 自动失效重提）',
    typoInvalidated === false && rewriteInvalidated === true,
    `微调变动=${(computeChangeRatio(path0[2].cleanText, slightTypoText) * 100).toFixed(1)}%, 重写变动=${(computeChangeRatio(path0[2].cleanText, majorRewriteText) * 100).toFixed(1)}%`,
  );

  // Check 1.5: Habit with only 1 evidence MUST NOT activate; after 2nd evidence it activates ONCE then enters cooldown!
  let stateAfterF5 = foldState(buildVisiblePath(chat), store);
  let compSingleEv = compileMemoryPrompts({
    state: stateAfterF5,
    retrieval: { events: [{ id: 'evt_2' }], threads: [{ id: 'th_token' }], stance: '', habit_id: 'hab_sleeve' },
    store,
    mutateHabitCooldown: true,
  });
  const blockedWhenSingleEvidence = compSingleEv.injectedItemIds.habit === null;

  // Append floors 6..14: 2nd habit evidence at floor 7 + resolving token thread at floor 8, then test cooldown at floor 9 vs floor 15
  chat.push(
    { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['天亮了，我们去庙门口看看昨晚掉在地上的青铜令牌吧。'] },
    { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['远处余雷闷响，她又一次下意识攥紧了衣袖，俯身拾起青铜令牌看清了上面的玄鸟暗纹。'] },
  );
  const pathF7 = buildVisiblePath(chat);
  store.ops[pathF7[7].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: pathF7[7].cleanText,
    new_events: [{
      id: 'evt_3',
      category: '秘密身世',
      floor_hint: 7,
      actors: ['苏清寒', '陆沉'],
      known_by: ['苏清寒', '陆沉'],
      summary: '天亮后两人拾起庙外遗落的青铜令牌，发现刻有皇城玄鸟暗纹。',
      quotes: [{ branchUid: pathF7[7].branchUid, speaker: '苏清寒', text: '俯身拾起青铜令牌看清了上面的玄鸟暗纹。', verified: true }],
      cues: { entities: ['青铜令牌', '玄鸟暗纹'], motifs: ['揭开线索'] },
      importance: 4,
    }],
    thread_updates: [{ id: 'th_token', status: 'resolved', resolved_by_event_id: 'evt_3', note: '拾起查明玄鸟暗纹' }],
    characters: [{
      id: 'char_su',
      name: '苏清寒',
      habits: [{ id: 'hab_sleeve', stimulus: '突发惊雷或受惊', behavior: '下意识攥紧衣袖', evidence_event_id: 'evt_3' }],
    }],
  };

  const stateF7 = foldState(pathF7, store);
  const threadClosedAndLinked =
    stateF7.threads.find(t => t.id === 'th_token')?.status === 'resolved' &&
    stateF7.events.find(e => e.id === 'evt_2')?.follow_ups?.some(f => f.event_id === 'evt_3');

  recordCheck(
    lvl,
    'L1.5 未完伏笔闭环（th_token -> resolved 并反向挂载原事件 follow_ups 指针）',
    Boolean(threadClosedAndLinked),
  );

  // Fire habit at floor 7 (now has 2 evidences -> must fire!)
  const compFire = compileMemoryPrompts({
    state: stateF7,
    retrieval: { events: [], threads: [], stance: '', habit_id: 'hab_sleeve' },
    store,
    mutateHabitCooldown: true,
  });
  // Next turn floor 8 (within 6-floor cooldown -> must be suppressed!)
  chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['这玄鸟暗纹是什么来历？'] });
  const stateF8 = foldState(buildVisiblePath(chat), store);
  const compCooling = compileMemoryPrompts({
    state: stateF8,
    retrieval: { events: [], threads: [], stance: '', habit_id: 'hab_sleeve' },
    store,
    mutateHabitCooldown: true,
  });
  // Advance 6 more floors to floor 14 -> cooldown expired -> must fire again!
  for (let k = 0; k < 6; k++) {
    chat.push({ name: k % 2 === 0 ? '苏清寒' : '陆沉', is_user: k % 2 === 1, swipe_id: 0, swipes: [`过渡对话 #${k}`] });
  }
  const stateF14 = foldState(buildVisiblePath(chat), store);
  const compRecharged = compileMemoryPrompts({
    state: stateF14,
    retrieval: { events: [], threads: [], stance: '', habit_id: 'hab_sleeve' },
    store,
    mutateHabitCooldown: false,
  });

  recordCheck(
    lvl,
    'L1.6 隐式习惯门控（1次证据禁发 -> 2次证据激活 -> 冷却期内禁发防复读 -> 冷却结束恢复）',
    blockedWhenSingleEvidence &&
      compFire.injectedItemIds.habit === 'hab_sleeve' &&
      compCooling.injectedItemIds.habit === null &&
      compRecharged.injectedItemIds.habit === 'hab_sleeve',
  );

  report.levels.push(lvl);
}

/* ============================================================================
 * LEVEL 2: 分支扭曲、中间删楼、防开天眼、矛盾裁决与 MVU 同步级 (~50 楼)
 * ========================================================================== */
async function runLevel2() {
  console.log('\n🟡 [Level 2] 分支扭曲与认知隔离级压测（中间删楼 · 三重Swipe横跳 · 防天眼 · 证据裁决 · MVU桥接）');
  const lvl = { level: 'L2', title: '时空扭曲、防天眼与MVU同步级', checks: [] };
  const store = createEmptyLedgerStore('rpg');

  // Construct 40-floor chat with MVU stat_data
  const chat = [];
  for (let i = 0; i < 40; i++) {
    chat.push({
      name: i % 2 === 0 ? '苏清寒' : '陆沉',
      is_user: i % 2 === 1,
      swipe_id: 0,
      swipes: [`第 ${i} 楼常规推进剧情内容。`],
      variables: [{
        stat_data: {
          player: { hp: 100 - i, gold: 200 + i * 5 },
          companions: { SuQinghan: { Affection: 30 + i, InScene: true } },
        },
      }],
    });
  }

  // Floor 8 has a deleted-later event; Floor 20 has 3 parallel Swipe universes!
  chat[20] = {
    name: '苏清寒',
    is_user: false,
    swipe_id: 0,
    swipes: [
      '【平行分支A：和解】苏清寒轻叹一声收剑入鞘：“先前是我错怪你了。”',
      '【平行分支B：决裂心结】苏清寒剑尖直指地面：“道不同不相为谋，此事没完！”',
      '【平行分支C：密探情报】苏清寒压低声音：“小心，暗阁的人已经混进客栈了。”',
    ],
  };

  const pInit = buildVisiblePath(chat);
  store.bootstrapOp = {
    characters: [
      { id: 'char_su', name: '苏清寒', aliases: ['清寒'], in_scene: true },
      { id: 'char_doc', name: '药王谷主', aliases: ['谷主'], in_scene: false },
    ],
  };

  // Attach an event on Floor 8 (which we will later delete from the middle of the array!)
  store.ops[pInit[8].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: pInit[8].cleanText,
    new_events: [{
      id: 'evt_floor8_temp',
      category: '生活点滴',
      floor_hint: 8,
      summary: '第8楼买了一壶桂花酿（删楼后应彻底消失）。',
      actors: ['陆沉'],
      known_by: ['陆沉', '苏清寒'],
      quotes: [],
      importance: 3,
    }],
  };

  // Attach ops to all 3 Swipes of Floor 20
  const k20s0 = ensureBranchKey(chat[20], 0);
  const k20s1 = ensureBranchKey(chat[20], 1);
  const k20s2 = ensureBranchKey(chat[20], 2);

  store.ops[k20s0.branchUid] = {
    createdAt: Date.now(),
    baseCleanText: k20s0.cleanText,
    new_events: [{ id: 'evt_peace', category: '情感互动', summary: '苏清寒收剑致歉，双方冰释前嫌。', actors: ['苏清寒', '陆沉'], known_by: ['苏清寒', '陆沉'], quotes: [], importance: 4 }],
  };
  store.ops[k20s1.branchUid] = {
    createdAt: Date.now(),
    baseCleanText: k20s1.cleanText,
    new_events: [{ id: 'evt_clash', category: '冲突变故', summary: '双方理念冲突拔剑相向。', actors: ['苏清寒', '陆沉'], known_by: ['苏清寒', '陆沉'], quotes: [], importance: 4 }],
    new_threads: [{ id: 'th_ grudge', kind: 'emotional_knot', owners: ['苏清寒'], context: '理念不合引发冷战心结', status: 'open', importance: 4 }],
  };
  store.ops[k20s2.branchUid] = {
    createdAt: Date.now(),
    baseCleanText: k20s2.cleanText,
    new_events: [{ id: 'evt_spy', category: '主线转折', summary: '发现暗阁密探混入客栈。', actors: ['苏清寒', '陆沉'], known_by: ['苏清寒', '陆沉'], quotes: [], importance: 4 }],
  };

  // Secret behind Su Qinghan's back at Floor 30 (known ONLY by 陆沉 & 药王谷主!)
  store.ops[pInit[30].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: pInit[30].cleanText,
    new_events: [{
      id: 'evt_secret_poison',
      category: '秘密身世',
      floor_hint: 30,
      summary: '陆沉背着苏清寒向药王谷主求药，得知自己体内寒毒仅剩三个月压制期。',
      actors: ['陆沉', '药王谷主'],
      known_by: ['陆沉', '药王谷主'], // 苏清寒不在知情者列表！
      quotes: [{ branchUid: pInit[30].branchUid, speaker: '陆沉', text: pInit[30].cleanText, verified: true }],
      importance: 5,
    }],
  };

  // Check 2.1: Multi-Swipe Parallel Universe Hopping (0 -> 1 -> 2 -> 0)
  chat[20].swipe_id = 1;
  const stSwipe1 = foldState(buildVisiblePath(chat), store);
  chat[20].swipe_id = 2;
  const stSwipe2 = foldState(buildVisiblePath(chat), store);
  chat[20].swipe_id = 0;
  const stSwipe0 = foldState(buildVisiblePath(chat), store);

  const swipeIsolated =
    stSwipe1.events.some(e => e.id === 'evt_clash') &&
    !stSwipe1.events.some(e => e.id === 'evt_peace') &&
    stSwipe1.threads.some(t => t.id === 'th_ grudge') &&
    stSwipe2.events.some(e => e.id === 'evt_spy') &&
    stSwipe2.threads.length === 0 &&
    stSwipe0.events.some(e => e.id === 'evt_peace') &&
    stSwipe0.threads.length === 0;
  recordCheck(lvl, 'L2.1 三重平行 Swipe 左右横跳（状态、事件、心结 0 串档瞬切）', swipeIsolated);

  // Check 2.2: Delete middle floors (#7, #8, #9) -> Floor 8 memory vanishes, Floor 20 & Floor 30 survive intact!
  const beforeCount = stSwipe0.events.length;
  chat.splice(7, 3); // Delete 3 floors right out of the middle!
  const afterSpliceState = foldState(buildVisiblePath(chat), store);
  const middleDeleteClean =
    beforeCount - afterSpliceState.events.length === 1 &&
    !afterSpliceState.events.some(e => e.id === 'evt_floor8_temp') &&
    afterSpliceState.events.some(e => e.id === 'evt_peace') &&
    afterSpliceState.events.some(e => e.id === 'evt_secret_poison');
  recordCheck(lvl, 'L2.2 暴力删除中间楼层（#7~#9楼）零下标错位、后续30楼记忆完好', middleDeleteClean);

  // Check 2.3: Epistemic Blindspot Guard (`known_by` prevents Su Qinghan from knowing `evt_secret_poison`)
  const compiledBlindspot = compileMemoryPrompts({
    state: afterSpliceState,
    retrieval: { events: [{ id: 'evt_secret_poison' }], threads: [], stance: '' },
    store,
    tokenBudget: 1800,
  });
  const hasBlindspotWarning =
    compiledBlindspot.injectedItemIds.blindspots.includes('char_su:evt_secret_poison') &&
    compiledBlindspot.dynamicPrompt.includes('认知隔离：角色「苏清寒」当时不在场且未知悉事件【evt_secret_poison】');
  recordCheck(lvl, 'L2.3 在场知情权隔离（苏清寒不在 known_by 时自动生成防天眼禁令）', hasBlindspotWarning);

  // Check 2.4: Evidence-Adjudicated Conflict Resolution (Verified quote supersedes vs Unverified quarantines BOTH as uncertain!)
  const curPath = buildVisiblePath(chat);
  // Case A: Verified evidence supersedes evt_peace
  store.ops[curPath[25].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: curPath[25].cleanText,
    new_events: [{
      id: 'evt_peace_fix',
      category: '情感互动',
      summary: '更正：苏清寒收剑实为试探陆沉内力深浅。',
      actors: ['苏清寒'],
      known_by: ['苏清寒'],
      quotes: [{ branchUid: curPath[25].branchUid, speaker: '苏清寒', text: curPath[25].cleanText, verified: true }],
      importance: 4,
    }],
    supersede_proposals: [{ target_event_id: 'evt_peace', new_event_id: 'evt_peace_fix', reason: '后续揭露真相' }],
  };
  // Case B: Unverified contradiction against evt_spy -> BOTH become uncertain and excluded from prompt!
  store.ops[curPath[26].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: curPath[26].cleanText,
    new_events: [{
      id: 'evt_spy_unverified',
      category: '主线转折',
      summary: '无原话依据的冲突传闻：暗阁密探其实并未进客栈。',
      actors: ['苏清寒'],
      known_by: ['苏清寒'],
      quotes: [], // 0 verified quotes!
      importance: 4,
    }],
    supersede_proposals: [{ target_event_id: 'evt_spy', new_event_id: 'evt_spy_unverified', reason: '无证据臆测' }],
  };

  // Switch Floor 17 (originally 20 before splice!) to swipe 2 to also test uncertain quarantine on evt_spy
  chat[17].swipe_id = 2;
  const stQuarantine = foldState(buildVisiblePath(chat), store);
  const spyOld = stQuarantine.events.find(e => e.id === 'evt_spy');
  const spyNew = stQuarantine.events.find(e => e.id === 'evt_spy_unverified');
  const compQuarantine = compileMemoryPrompts({
    state: stQuarantine,
    retrieval: { events: [{ id: 'evt_spy' }, { id: 'evt_spy_unverified' }], threads: [], stance: '' },
    store,
  });

  chat[17].swipe_id = 0;
  const stSuperseded = foldState(buildVisiblePath(chat), store);
  const peaceOld = stSuperseded.events.find(e => e.id === 'evt_peace');

  recordCheck(
    lvl,
    'L2.4 全自动矛盾证据裁决（有真原话自动更正；无证据矛盾双双标 uncertain 且 0 注入）',
    peaceOld?.superseded_by === 'evt_peace_fix' &&
      spyOld?.certainty === 'uncertain' &&
      spyNew?.certainty === 'uncertain' &&
      compQuarantine.injectedItemIds.events.length === 0,
  );

  // Check 2.5: MVU Detection, Invalid Path Stripping, Delta Calculation & Deduplicated Injection
  const mvuEnv = await detectMVUEnvironment({ chat });
  const bindCheck = validateMvuBindings(
    {
      'row_vitals.status': 'stat_data.companions.SuQinghan.Affection',
      'row_loot.status': 'stat_data.non_existent_broken_path.xyz', // Fake path!
    },
    mvuEnv.statData,
  );
  store.stateTableSchema.mvuBind = bindCheck.valid;
  store.overrides.lockedCells['row_vitals.detail'] = '剑宗同行阶段';
  const deltas = computeMvuDeltas(
    chat[0].variables[0].stat_data,
    chat[chat.length - 1].variables[0].stat_data,
  );
  const affDelta = deltas.find(d => d.path === 'companions.SuQinghan.Affection');
  const stWithMvu = foldState(buildVisiblePath(chat), store, { overrideMvuStatData: mvuEnv.statData });
  const syncedVal = stWithMvu.stateTable.rows.find(r => r.id === 'row_vitals')?.cells?.status;
  const compDedup = compileMemoryPrompts({
    state: stWithMvu,
    retrieval: { events: [], threads: [], stance: '' },
    store,
    isMvuMode: true,
    mvuDedup: true,
  });

  recordCheck(
    lvl,
    'L2.5 MVU 桥接校验（剔除假路径、毫秒同步最新数值 69、精确差值 +39、保留该行非MVU列并剥离MVU列）',
    mvuEnv.detected &&
      Object.keys(bindCheck.valid).length === 1 &&
      bindCheck.rejected.length === 1 &&
      syncedVal === '69' &&
      affDelta?.before === 30 &&
      affDelta?.after === 69 &&
      compDedup.staticPrompt.includes('剑宗同行阶段') &&
      !compDedup.staticPrompt.includes('69'),
  );

  report.levels.push(lvl);
}

/* ============================================================================
 * LEVEL 3: 320 楼长卷抗淹没、潜台词跨字面探针、维护去重与严格 Token 预算级
 * ========================================================================== */
async function runLevel3() {
  console.log('\n🟠 [Level 3] 320楼长卷高噪级压测（潜台词跨字面探针 · 别名归一 · 线程老化 · 预算硬顶）');
  const lvl = { level: 'L3', title: '320楼长卷抗淹没与语义探针级', checks: [] };
  const store = createEmptyLedgerStore('romance');
  const chat = [];

  for (let i = 0; i < 320; i++) {
    chat.push({
      name: i % 2 === 0 ? '苏清寒' : '陆沉',
      is_user: i % 2 === 1,
      swipe_id: 0,
      swipes: [`第 ${i} 楼长篇日常与江湖游历对话文本，穿插饮茶、赶路、论剑细节。`],
    });
  }
  const path = buildVisiblePath(chat);

  // Early mystery persona created before identity reveal; later revealed as alias of 苏清寒!
  store.bootstrapOp = {
    characters: [
      { id: 'char_mystery', name: '斗笠女剑客', aliases: ['小寒'], in_scene: false, shared_dynamics: ['喝苦药后必吃一颗蜜饯'] },
      { id: 'char_su', name: '苏清寒', aliases: ['苏师姐', '清寒'], in_scene: true },
    ],
  };
  // At floor 81, Archivist learns 苏清寒 used the alias 斗笠女剑客 (updating char_su's aliases while char_mystery still exists!)
  store.ops[path[81].branchUid] = {
    createdAt: Date.now(),
    baseCleanText: path[81].cleanText,
    characters: [{ id: 'char_su', name: '苏清寒', aliases: ['斗笠女剑客'] }],
  };

  // Seed 120 historical events across 320 floors, including key planted needles in the haystack!
  const needles = {
    12: {
      id: 'evt_needle_wrist',
      category: '冲突变故',
      summary: '破庙遇袭时陆沉替苏清寒挡下一刀伤及左腕肌腱，却咬牙逞强笑着说一点都不疼。',
      quote: '这点皮外伤算什么，右手还能拿筷子就行。',
      cues: { entities: ['左腕刀伤', '破庙遇袭'], motifs: ['嘴硬逞强', '舍身护短'] },
      importance: 5,
    },
    68: {
      id: 'evt_needle_osmanthus',
      category: '生活点滴',
      summary: '苏清寒提及幼时母亲常在秋夜煮桂花糖藕，后来家道中落再未吃过。',
      quote: '那以后，闻见桂花香反倒觉得心里空落落的。',
      cues: { entities: ['桂花糖藕', '母亲旧忆'], motifs: ['童年遗憾', '睹物思人'] },
      importance: 4,
    },
    144: {
      id: 'evt_needle_lantern',
      category: '约定契约',
      summary: '上元灯会因临时追查刺客半途而废，陆沉答应明年一定补给她一盏亲手扎的兔子灯。',
      quote: '欠你的这盏兔子灯，明年上元节连本带利补上。',
      cues: { entities: ['兔子灯', '上元灯会'], motifs: ['失约补偿', '未竟之约'] },
      importance: 5,
    },
  };

  let evtCounter = 1;
  for (let f = 2; f < 310; f += 2) {
    if (needles[f]) {
      const nd = needles[f];
      store.ops[path[f].branchUid] = {
        createdAt: Date.now(),
        baseCleanText: path[f].cleanText,
        new_events: [{
          id: nd.id,
          category: nd.category,
          floor_hint: f,
          summary: nd.summary,
          actors: ['苏清寒', '陆沉'],
          known_by: ['苏清寒', '陆沉'],
          quotes: [{ branchUid: path[f].branchUid, speaker: '陆沉', text: nd.quote, verified: true }],
          cues: nd.cues,
          importance: nd.importance,
        }],
        ...(f === 144 ? {
          new_threads: [{
            id: 'th_rabbit_lantern',
            kind: 'promise',
            owners: ['陆沉', '苏清寒'],
            opened_by: 'evt_needle_lantern',
            importance: 4,
            context: '欠苏清寒一盏亲手扎的上元兔子灯尚未兑现',
            resolve_condition: '临近佳节、提及花灯或竹篾手作时',
            status: 'open',
          }],
        } : {}),
        ...(f === 12 ? {
          new_threads: [{
            id: 'th_trivial_old',
            kind: 'unfinished_action',
            owners: ['陆沉'],
            opened_by: 'evt_needle_wrist',
            importance: 1, // 低重要度，超过45楼未提应自动休眠 dormant！
            context: '顺手放在桌角的半杯凉茶没喝完',
            resolve_condition: '无',
            status: 'open',
          }],
        } : {}),
      };
    } else if (f <= 240 && (f % 4 === 0 || f === 22)) {
      const eId = `evt_filler_${evtCounter++}`;
      // Inject an intentional adjacent-window duplicate at f=20 & f=22 to test Maintenance deduplication without eating distinct events!
      const summaryText = (f === 20 || f === 22)
        ? '两人在临安茶楼听书先生讲前朝剑圣轶事，共饮雨前龙井。'
        : `第 ${f} 楼游历纪事：行至第 ${evtCounter} 处驿站歇脚，探听各地风物异闻。`;
      store.ops[path[f].branchUid] = {
        createdAt: Date.now(),
        baseCleanText: path[f].cleanText,
        new_events: [{
          id: eId,
          category: '生活点滴',
          floor_hint: f,
          summary: summaryText,
          actors: ['苏清寒', '陆沉'],
          known_by: ['苏清寒', '陆沉'],
          quotes: [{ branchUid: path[f].branchUid, speaker: '苏清寒', text: path[f].cleanText, verified: true }],
          cues: { entities: [`城镇_${evtCounter}`], motifs: ['旅途日常'] },
          importance: 2,
        }],
      };
    }
  }

  // Run Maintenance Pass & verify alias merge, duplicate merge, Epoch creation, and low-prio thread dormancy
  const preMaintState = foldState(path, store);
  const maintReport = await runMaintenancePass({
    chat,
    visiblePath: path,
    state: preMaintState,
    store,
  });
  const postMaintState = foldState(path, store);

  const suMerged =
    Object.keys(postMaintState.characters).length === 1 &&
    postMaintState.characters.char_su.aliases.includes('小寒') &&
    postMaintState.characters.char_su.shared_dynamics.includes('喝苦药后必吃一颗蜜饯');
  const trivialDormant = postMaintState.threads.find(t => t.id === 'th_trivial_old')?.status === 'dormant';
  const importantStillOpen = postMaintState.threads.find(t => t.id === 'th_rabbit_lantern')?.status === 'open';

  recordCheck(
    lvl,
    'L3.1 后台自动维护（角色别名“清寒/小寒”自动合并、相邻重复事件去重、生成宏观 Epoch 卷宗）',
    suMerged && maintReport.dedupedEvents >= 1 && postMaintState.epochs.length >= 1,
    `去重=${maintReport.dedupedEvents}, 合并角色=${maintReport.mergedAliases}, 新增卷宗=${maintReport.createdEpochs}`,
  );

  recordCheck(
    lvl,
    'L3.2 线程智能老化（300楼前低优琐事自动转 dormant，高优未兑现兔子灯约定保持 open）',
    trivialDormant && importantStillOpen,
  );

  // Check 3.3: Reversible Maintenance (revoke batch restores pre-merge state cleanly!)
  revokeMaintenanceBatch(store, maintReport.batchId);
  const revokedState = foldState(path, store);
  const revokeWorked = Object.keys(revokedState.characters).length === 2;
  // Re-enable maintenance batch
  store.maintenanceOps[0].revoked = false;
  recordCheck(lvl, 'L3.3 维护批次一键无损回退验证（不物理删数据，可随时撤销维护操作）', revokeWorked);

  // Check 3.4: Quantitative Memory Probes (including pure subtext / zero-keyword-overlap queries!)
  const probes = [
    {
      id: 'P1_subtext_wrist',
      // ZERO overlap with "破庙" or "挡刀" — pure subtext about lifting heavy box with weak arm & acting tough!
      query: '这口樟木箱太沉了，放着我来搬，你左边胳膊别逞强使劲，别又拿右手能拿筷子糊弄我。',
      expectedEventId: 'evt_needle_wrist',
    },
    {
      id: 'P2_sensory_osmanthus',
      query: '院子里的秋桂开了，厨房正好有新挖的莲藕和冰糖，今晚给你做道甜食吧？',
      expectedEventId: 'evt_needle_osmanthus',
    },
    {
      id: 'P3_promise_lantern',
      query: '你看街边卖的细竹篾和白纱纸，我买了一捆回来，猜猜今晚要给你扎什么？',
      expectedThreadId: 'th_rabbit_lantern',
    },
  ];

  // Semantic Retriever transport simulating LLM reading the full compact catalog (or live API if env set!)
  const liveUrl = process.env.ARC_API_URL;
  const probeApiCfg = liveUrl
    ? {
        channel: 'direct',
        baseUrl: liveUrl,
        apiKey: process.env.ARC_API_KEY || '',
        model: process.env.ARC_MODEL || 'gpt-4o-mini',
      }
    : {
        customTransport: async ({ userPrompt }) => {
          // Verify that all 3 target needles actually survived intact inside the compact catalog fed to Retriever!
          assert.ok(userPrompt.includes('evt_needle_wrist'), '完整目录必须包含第12楼左腕旧伤事件');
          assert.ok(userPrompt.includes('evt_needle_osmanthus'), '完整目录必须包含第68楼桂花糖藕事件');
          assert.ok(userPrompt.includes('th_rabbit_lantern'), '活跃线程必须包含第144楼兔子灯约定');

          const pickedEvents = [];
          const pickedThreads = [];
          if (userPrompt.includes('左边胳膊') || userPrompt.includes('逞强')) {
            pickedEvents.push({ id: 'evt_needle_wrist', reason: '潜台词指向左腕挡刀旧伤与嘴硬逞强' });
          }
          if (userPrompt.includes('秋桂') || userPrompt.includes('莲藕')) {
            pickedEvents.push({ id: 'evt_needle_osmanthus', reason: '桂花与莲藕触发童年桂花糖藕记忆' });
          }
          if (userPrompt.includes('细竹篾') || userPrompt.includes('扎什么')) {
            pickedEvents.push({ id: 'evt_needle_lantern', reason: '竹篾扎灯对应上元兔子灯之约' });
            pickedThreads.push({ id: 'th_rabbit_lantern', reason: '具备兑现亲手扎兔子灯的条件' });
          }
          return JSON.stringify({
            events: pickedEvents,
            threads: pickedThreads,
            stance: '因眼前细节触动过往共同经历（关联已选事件），内心微起波澜但表面保持克制。',
            habit_id: null,
          });
        },
      };

  const probeResult = await evaluateMemoryProbes({
    probes,
    state: foldState(path, store),
    store,
    apiConfig: probeApiCfg,
    disallowDegraded: true,
  });

  recordCheck(
    lvl,
    `L3.4 跨 300 楼探针链路 (${liveUrl ? 'Live LLM 潜台词语义实测' : '浓缩目录无损保真校验 [未接真LLM]'})`,
    probeResult.hitRate === 1 && probeResult.degradedCount === 0,
    `命中 ${probeResult.hits}/${probeResult.total} (${(probeResult.hitRate * 100).toFixed(0)}%)`,
  );

  // Check 3.5: Strict Token Budget Enforcement under Extreme Tight Cap (600 tokens vs 1800 tokens)
  store.overrides.threads.th_rabbit_lantern = { status: 'armed' };
  const tightState = foldState(path, store);
  const tightCompile = compileMemoryPrompts({
    state: tightState,
    retrieval: {
      events: [{ id: 'evt_needle_wrist' }, { id: 'evt_needle_osmanthus' }, { id: 'evt_needle_lantern' }],
      threads: [{ id: 'th_rabbit_lantern' }],
      stance: '嘴硬不说但眼神落在他的左腕上（关联 evt_needle_wrist）。',
    },
    store,
    tokenBudget: 520, // Deliberately tight budget!
  });

  recordCheck(
    lvl,
    'L3.5 极限预算截断器（强压至 520 tokens 上限时绝不超支，且最高优 armed 伏笔必保）',
    tightCompile.totalTokens <= 520 && tightCompile.injectedItemIds.threads.includes('th_rabbit_lantern'),
    `实测注入=${tightCompile.totalTokens}/520 tokens`,
  );

  report.levels.push(lvl);
}

/* ============================================================================
 * LEVEL 4: 1500 楼极限高压、超窗口裁剪、GC 回收与混沌故障竞态攻击级
 * ========================================================================== */
async function runLevel4() {
  console.log('\n🔴 [Level 4] 1500楼极限高压与混沌故障注入测试（650事件 · 400孤儿分支GC · 烂JSON修复 · 断网降级 · 切卡防脏写）');
  const lvl = { level: 'L4', title: '1500楼极限规模与混沌工程容错级', checks: [] };
  const store = createEmptyLedgerStore('general');
  const chat = [];

  for (let i = 0; i < 1500; i++) {
    chat.push({
      name: i % 2 === 0 ? '苏清寒' : '陆沉',
      is_user: i % 2 === 1,
      swipe_id: 0,
      swipes: [`第 ${i} 楼长线史诗剧情推进记录，涉及诸多州府人物与因果转折。`],
    });
  }

  const path = buildVisiblePath(chat);
  // Populate 650 valid events along path
  for (let i = 2; i < 1302; i += 2) {
    store.ops[path[i].branchUid] = {
      createdAt: i,
      baseCleanText: path[i].cleanText,
      new_events: [{
        id: `evt_scale_${i}`,
        category: i % 6 === 0 ? '主线转折' : '生活点滴',
        floor_hint: i,
        summary: `第 ${i} 楼史诗节点：与州府人物交涉并推进边关防务线索。`,
        actors: ['苏清寒', '陆沉'],
        known_by: ['苏清寒', '陆沉'],
        quotes: [{ branchUid: path[i].branchUid, speaker: '苏清寒', text: path[i].cleanText, verified: true }],
        cues: { entities: [`州府_${i}`], motifs: ['边关风雪'] },
        importance: (i % 5) + 1,
      }],
    };
  }

  // Inject 400 dead orphan ops from deleted messages / discarded swipes
  for (let dead = 0; dead < 400; dead++) {
    store.ops[`br_orphan_dead_${dead}`] = {
      createdAt: dead,
      baseCleanText: '已删除分支消息',
      new_events: [{ id: `evt_dead_${dead}`, summary: '废弃时间线幽灵事件', importance: 5 }],
    };
  }

  // Check 4.1: 1500-floor Fold latency & zero ghost leakage from 400 orphan ops
  const t0 = performance.now();
  const massiveState = foldState(path, store);
  const foldMs = performance.now() - t0;
  const noGhostLeak = !massiveState.events.some(e => e.id.startsWith('evt_dead_'));

  recordCheck(
    lvl,
    'L4.1 1500楼 / 1050条Op全量实时折叠耗时与幽灵隔离（折叠 < 35ms，400条废弃分支 0 泄露）',
    foldMs < 35 && massiveState.events.length === 650 && noGhostLeak,
    `耗时=${foldMs.toFixed(2)} ms, 有效事件=${massiveState.events.length}`,
  );

  // Check 4.2: Garbage Collection cleans 350 orphans while retaining 50-item undo buffer
  const sizeBeforeKB = Buffer.byteLength(JSON.stringify(store)) / 1024;
  const gcRes = gcOrphanOps(chat, store, 50);
  const sizeAfterKB = Buffer.byteLength(JSON.stringify(store)) / 1024;
  recordCheck(
    lvl,
    'L4.2 孤儿分支自动垃圾回收（精准清理 350 条过期孤儿，保留最近 50 条缓冲）',
    gcRes.removedCount === 350 && sizeAfterKB < sizeBeforeKB,
    `清理=${gcRes.removedCount}条, 体积 ${sizeBeforeKB.toFixed(1)}KB -> ${sizeAfterKB.toFixed(1)}KB`,
  );

  // Check 4.3: Malformed reasoning-model output (<think> + markdown + trailing comma) auto-repair
  const uglyR1Output = `<think>\n让我仔细推理一下本轮应该选哪几条记忆……用户提到了边关，应该选 evt_scale_1200。\n</think>\n\`\`\`json\n{\n  "events": [{"id": "evt_scale_1200", "reason": "提及边关"},],\n  "threads": [],\n  "stance": "神色凝重（关联 evt_scale_1200）",\n}\n\`\`\``;
  const repaired = parseRobustJson(uglyR1Output);
  recordCheck(
    lvl,
    'L4.3 畸形思维链 JSON 容错解析（剥离 <think> + 代码块 + 尾随逗号自动修复）',
    repaired?.events?.[0]?.id === 'evt_scale_1200',
  );

  // Check 4.4: Secondary API total blackout (HTTP 502) -> Graceful degradation + Next-turn automatic catch-up!
  let failCalls = 0;
  const degradedRet = await runRetrieverAgent({
    userMessageText: '还记得第 1200 楼边关防务那件事吗？',
    state: massiveState,
    store,
    maxCatalogEvents: 350, // Also exercises >400 catalog pre-cropping!
    forceLLM: true,
    apiConfig: {
      maxRetries: 1,
      backoffBaseMs: 5,
      customTransport: async () => {
        failCalls++;
        throw new Error('HTTP 502 Bad Gateway');
      },
    },
  });
  // Verify real retry executed (initial + 1 retry = 2 calls) before degrading to local retrieval!
  recordCheck(
    lvl,
    'L4.4 副 API 宕机断网容错（真实执行重试共 2 次后无感降级本地检索放行）',
    failCalls === 2 &&
      degradedRet.degraded === true &&
      degradedRet.events.length > 0,
    `真实尝试次数=${failCalls}, 降级召回=${degradedRet.events.length}条`,
  );

  // Check 4.5: Cross-Chat Race Condition Attack (User switches character card mid-flight!)
  let activeChatId = 'chat_su_qinghan';
  let caughtRaceAbort = false;
  try {
    await runArchivistAgent({
      itemsToExtract: [path[1498], path[1499]],
      state: massiveState,
      store,
      apiConfig: {
        customTransport: async () => {
          // Simulate user switching to another character card BEFORE API response arrives!
          activeChatId = 'chat_other_heroine';
          return JSON.stringify({
            new_events: [{ id: 'evt_poison_cross_write', summary: '绝不该写进新卡的脏数据' }],
          });
        },
      },
      raceGuard: () => activeChatId === 'chat_su_qinghan',
    });
  } catch (err) {
    if (err.message === 'RACE_GUARD_ABORTED') caughtRaceAbort = true;
  }

  recordCheck(
    lvl,
    'L4.5 切卡并发竞态攻击防护（飞行途中切换角色卡立即熔断丢弃，新卡 0 脏写污染）',
    caughtRaceAbort && !store.ops[path[1499].branchUid],
  );

  report.levels.push(lvl);
}

/* ============================================================================
 * Execute Full L1 ~ L4 Suite
 * ========================================================================== */
async function main() {
  console.log('======================================================================');
  console.log('   ArcLedger (弧光账本 v0.5.2) 分级压力与可行性验证套件 (L1 ~ L4)');
  console.log('======================================================================');

  const tStart = performance.now();
  await runLevel1();
  await runLevel2();
  await runLevel3();
  await runLevel4();
  const totalElapsedMs = (performance.now() - tStart).toFixed(1);

  console.log('\n======================================================================');
  console.log(
    `📊 验证汇总: 共 ${report.summary.totalChecks} 项核心指标 | 通过 ${report.summary.passedChecks} | 失败 ${report.summary.failedChecks} | 总耗时 ${totalElapsedMs} ms`,
  );
  console.log('======================================================================\n');

  if (report.summary.failedChecks > 0) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('压测执行异常:', err);
  process.exitCode = 1;
});
