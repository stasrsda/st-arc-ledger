/**
 * ArcLedger v0.5.3 — Adversarial & Full Integration Verification Suite
 * Directly targets every bug and test blindspot identified in the engineering audit:
 *   A1. Duplicate Event/Thread ID collision (both sequential & concurrent parallel Archivist)
 *   A2. Unconditional habit leakage when retriever returns null / unrelated scene
 *   A3. Unverified contradiction poisoning an evidenced/pinned/bootstrap memory
 *   A4. Dormant thread wake-up on strong match (both local fallback & LLM Retriever)
 *   A5. Real retry count, exponential backoff, hang timeout, and next-turn catch-up archival
 *   A6. Real index.js integration: Greeting-0 lazy bootstrap guard, live parallel commit race on CHAT_CHANGED,
 *       and zero permanent mutation of ctx.chat when setExtensionPrompt is absent
 *   A7. Sub-threshold (<5%) semantic-flip edit ("答应" -> "拒绝") invalidating multi-message batch ops
 *   A8. Honest 1500-floor × ~800-char realistic payload benchmark (storage size + end-to-end latency)
 *   A9. Paraphrased duplicate merge vs recurring daily preservation, Swipe deletion index shift,
 *       hostile malformed LLM schema sanitization, and edge-case sentence splitting
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  ensureBranchKey,
  computeChangeRatio,
  computeFingerprint,
  isOpInvalidatedByEdit,
  splitIntoSentences,
} from '../src/message-key.js';
import {
  createEmptyLedgerStore,
  buildVisiblePath,
  foldState,
} from '../src/fold-engine.js';
import { compileMemoryPrompts } from '../src/compiler.js';
import { localRetrieve } from '../src/local-search.js';
import {
  callSecondaryLLM,
  sanitizeOpPayload,
  runArchivistAgent,
  runRetrieverAgent,
} from '../src/llm-agents.js';
import { computeMvuDeltas } from '../src/mvu-bridge.js';
import { runMaintenancePass } from '../src/maintenance.js';
import { readFileSync } from 'node:fs';
import {
  initExtension,
  awaitPendingArchivist,
  resetRuntimeForTests,
  validateImportedLedgerPack,
} from '../index.js';

let total = 0;
let passed = 0;
const failures = [];

async function testCase(id, name, fn) {
  total++;
  const t0 = performance.now();
  try {
    const note = await fn();
    const ms = (performance.now() - t0).toFixed(2);
    passed++;
    console.log(`  ✅ [${id}] ${name}${note ? `  (${note})` : ''}  [${ms}ms]`);
  } catch (err) {
    failures.push({ id, name, error: err });
    console.error(`  ❌ [${id}] ${name}\n     -> ${err?.stack || err?.message || err}`);
  }
}

/* ---------------- Helper: Realistic Mock SillyTavern Host ---------------- */
function createMockSTHost({ withSetExtensionPrompt = true } = {}) {
  const handlers = {};
  const extensionPrompts = {};
  const chatsById = {
    chat_A: {
      chat: [
        {
          name: '苏清寒',
          is_user: false,
          swipe_id: 0,
          swipes: [
            '【开场A1】现代图书馆窗边，苏清寒合上书本看向你。',
            '【开场A2】荒山古刹夜雨滂沱，苏清寒持剑守在火堆旁。',
          ],
        },
      ],
      metadata: {},
    },
    chat_B: {
      chat: [
        {
          name: '沈星遥',
          is_user: false,
          swipe_id: 0,
          swipes: ['【另一张卡】星舰舰桥警报闪烁，沈星遥回头示意你入座。'],
        },
      ],
      metadata: {},
    },
  };

  let currentChatId = 'chat_A';

  const ctx = {
    get chatId() {
      return currentChatId;
    },
    characterId: 0,
    name1: '陆沉',
    name2: '苏清寒',
    maxContext: 32000,
    characters: [{ name: '苏清寒', description: '清冷剑修' }],
    extensionSettings: {},
    get chat() {
      return chatsById[currentChatId].chat;
    },
    get chatMetadata() {
      return chatsById[currentChatId].metadata;
    },
    event_types: {
      CHAT_CHANGED: 'chat_changed',
      MESSAGE_SWIPED: 'message_swiped',
      MESSAGE_DELETED: 'message_deleted',
      MESSAGE_EDITED: 'message_edited',
      MESSAGE_RECEIVED: 'message_received',
      GENERATION_ENDED: 'generation_ended',
      GENERATION_STOPPED: 'generation_stopped',
    },
    eventSource: {
      on(evt, fn) {
        (handlers[evt] = handlers[evt] || []).push(fn);
      },
      emit(evt, data) {
        for (const fn of handlers[evt] || []) fn(data);
      },
    },
    ...(withSetExtensionPrompt
      ? {
          setExtensionPrompt(key, text, pos, depth, scan, role) {
            extensionPrompts[key] = { text, pos, depth, scan, role };
          },
        }
      : {}),
    saveSettingsDebounced() {},
    async saveMetadata() {},
  };

  return {
    ctx,
    chatsById,
    extensionPrompts,
    switchChat(nextId) {
      currentChatId = nextId;
      ctx.eventSource.emit('chat_changed');
    },
  };
}

async function runAll() {
  console.log('======================================================================');
  console.log('   ArcLedger v0.5.3 对抗性审计回归与宿主集成验证套件 (A1 ~ A9)');
  console.log('======================================================================\n');

  /* ---------------------------------------------------------------------- */
  console.log('🔬 组一：核心状态与安全边界反例测试 (A1 ~ A4)');

  await testCase('A1', '事件与线程 ID 撞号防护（连续返回相同 evt_1 / th_1 绝不覆盖旧记忆且外键同步重映射）', async () => {
    const store = createEmptyLedgerStore();
    const chat = [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['初遇开场。'] },
      { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['第一轮赠剑。'] },
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['苏清寒收下古剑：“此剑我且收下。”'] },
      { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['第二轮赠药。'] },
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['苏清寒接过金疮药：“多谢你的伤药。”'] },
    ];
    const path = buildVisiblePath(chat);

    // Lazy LLM stubbornly returns id="evt_1" and thread id="th_1" on BOTH turns!
    const opTurn1 = await runArchivistAgent({
      itemsToExtract: [path[1], path[2]],
      state: foldState(path.slice(0, 3), store),
      store,
      apiConfig: {
        customTransport: async () => ({
          new_events: [{ id: 'evt_1', category: '情感互动', summary: '陆沉赠予古剑，苏清寒收下。', quote_refs: ['M1.S1'], importance: 4 }],
          new_threads: [{ id: 'th_1', kind: 'promise', opened_by: 'evt_1', context: '日后回赠剑穗', importance: 3 }],
          characters: [{ name: '苏清寒', new_stage: { label: '收剑承情', from_event: 'evt_1' } }],
        }),
      },
    });
    store.ops[path[2].branchUid] = { ...opTurn1, baseFp: computeFingerprint(path[2].cleanText) };

    const opTurn2 = await runArchivistAgent({
      itemsToExtract: [path[3], path[4]],
      state: foldState(path, store),
      store,
      apiConfig: {
        customTransport: async () => ({
          new_events: [{ id: 'evt_1', category: '生活点滴', summary: '陆沉递上金疮药，苏清寒道谢。', quote_refs: ['M1.S1'], importance: 4 }],
          new_threads: [{ id: 'th_1', kind: 'unfinished_action', opened_by: 'evt_1', context: '伤口尚未包扎完毕', importance: 3 }],
          characters: [{ name: '苏清寒', new_stage: { label: '疗伤互信', from_event: 'evt_1' } }],
        }),
      },
    });
    store.ops[path[4].branchUid] = { ...opTurn2, baseFp: computeFingerprint(path[4].cleanText) };

    // Also test fold-level defense in depth: force a raw un-remapped colliding ID directly into store.ops!
    chat.push({ name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['第三轮共饮清茶。'] });
    const pathWithF5 = buildVisiblePath(chat);
    store.ops[pathWithF5[5].branchUid] = {
      baseFp: computeFingerprint(pathWithF5[5].cleanText),
      new_events: [{ id: 'evt_1', category: '生活点滴', summary: '两人在亭中共饮清茶。', quotes: [], importance: 3 }],
    };

    const derived = foldState(pathWithF5, store);
    assert.equal(derived.events.length, 3, '三次撞号 evt_1 必须全部保留为 3 条独立事件');
    assert.ok(derived.events.some(e => e.summary.includes('古剑')));
    assert.ok(derived.events.some(e => e.summary.includes('金疮药')));
    assert.ok(derived.events.some(e => e.summary.includes('清茶')));
    assert.equal(derived.threads.length, 2, '两次撞号 th_1 必须全部保留为 2 条独立线程');
    const secondEvt = derived.events.find(e => e.summary.includes('金疮药'));
    const secondTh = derived.threads.find(t => t.context.includes('包扎'));
    const stages = derived.characters[Object.keys(derived.characters)[0]].stages;
    assert.equal(secondTh.opened_by, secondEvt.id, '重命名后的线程外键 opened_by 必须指向新事件 ID');
    assert.equal(stages[1].from_event, secondEvt.id, '角色阶段外键 from_event 必须同步指向新事件 ID');
    return `保留事件=${derived.events.map(e => e.id).join(', ')}`;
  });

  await testCase('A2', '习惯无触发情境严禁注入（无关日常 0 误触发，命中刺激词才触发且受冷却限制）', async () => {
    const store = createEmptyLedgerStore();
    const chat = [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['晴朗午后，茶馆内阳光明媚。'] },
      { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['这碟桂花糕味道不错，你尝一块？'] },
    ];
    store.bootstrapOp = {
      characters: [{
        id: 'char_su',
        name: '苏清寒',
        in_scene: true,
        habits: [{
          id: 'hab_thunder',
          stimulus: '突发惊雷或震耳雷声',
          behavior: '下意识攥紧衣袖指节发白',
          evidence: ['evt_a', 'evt_b'], // 已满 2 次证据且未在冷却期！
          cooldown: 6,
        }],
      }],
    };
    // Ensure evt_a & evt_b exist as dummy bootstrap events
    store.bootstrapOp.new_events = [
      { id: 'evt_a', summary: '旧雷雨记录A', importance: 2 },
      { id: 'evt_b', summary: '旧雷雨记录B', importance: 2 },
    ];

    const stateSunny = foldState(buildVisiblePath(chat), store);

    // 1. Local fallback retrieval on sunny tea-house chat -> habit_id MUST be null -> MUST NOT inject!
    const localSunny = localRetrieve('这碟桂花糕味道不错，你尝一块？', stateSunny);
    assert.equal(localSunny.habit_id, null, '无关晴天喝茶场景下本地检索不得匹配惊雷习惯');
    const compSunny = compileMemoryPrompts({
      state: stateSunny,
      retrieval: localSunny,
      store,
      mutateHabitCooldown: true,
    });
    assert.equal(compSunny.injectedItemIds.habit, null, 'retriever 未点名习惯时编译器严禁擅自注入习惯');
    assert.ok(!compSunny.dynamicPrompt.includes('攥紧衣袖'));

    // 2. LLM Retriever explicitly returns habit_id: null -> MUST NOT inject!
    const compLlmNull = compileMemoryPrompts({
      state: stateSunny,
      retrieval: { events: [], threads: [], stance: '放松品茗', habit_id: null },
      store,
      mutateHabitCooldown: true,
    });
    assert.equal(compLlmNull.injectedItemIds.habit, null);

    // 3. Thunder actually strikes -> localRetrieve matches stimulus -> injects ONCE, then cools down!
    const localThunder = localRetrieve('窗外突然炸开一道震耳雷声！', stateSunny);
    assert.equal(localThunder.habit_id, 'hab_thunder');
    const compThunder = compileMemoryPrompts({
      state: stateSunny,
      retrieval: localThunder,
      store,
      mutateHabitCooldown: true,
    });
    assert.equal(compThunder.injectedItemIds.habit, 'hab_thunder');
    return '晴天闲聊=0注入, 惊雷命中=精准注入';
  });

  await testCase('A3', '无证据矛盾提议防投毒（有真原话依据的旧记忆绝不被幻觉矛盾打成 uncertain）', async () => {
    const store = createEmptyLedgerStore();
    const chat = [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['开场。'] },
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['苏清寒郑重颔首：“三月之期一到，我必赴东海之约。”'] },
      { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['闲聊。'] },
    ];
    const path = buildVisiblePath(chat);

    // Floor 1: Solid memory backed by verified verbatim quote
    store.ops[path[1].branchUid] = {
      baseFp: computeFingerprint(path[1].cleanText),
      new_events: [{
        id: 'evt_solid',
        category: '约定契约',
        summary: '苏清寒承诺三月后必赴东海之约。',
        quotes: [{ branchUid: path[1].branchUid, speaker: '苏清寒', text: '苏清寒郑重颔首：“三月之期一到，我必赴东海之约。”', verified: true }],
        importance: 5,
      }],
    };

    // Floor 2: Hallucinating LLM tries to supersede evt_solid WITHOUT any verified quote!
    store.ops[path[2].branchUid] = {
      baseFp: computeFingerprint(path[2].cleanText),
      new_events: [{
        id: 'evt_poison',
        category: '约定契约',
        summary: '幻觉错误：苏清寒从未答应过东海之约。',
        quotes: [], // 0 verified evidence!
        importance: 4,
      }],
      supersede_proposals: [{ target_event_id: 'evt_solid', new_event_id: 'evt_poison', reason: 'AI幻觉误判' }],
    };

    const derived = foldState(path, store);
    const solid = derived.events.find(e => e.id === 'evt_solid');
    const poison = derived.events.find(e => e.id === 'evt_poison');

    assert.equal(solid.certainty, 'confirmed', '有真原话支撑的旧记忆绝不能被无证据提议污染为 uncertain');
    assert.equal(solid.superseded_by, null, '有真原话支撑的旧记忆绝不能被无证据提议覆盖');
    assert.equal(poison.certainty, 'uncertain', '无证据的攻击提议自身必须被隔离为 uncertain');

    const compiled = compileMemoryPrompts({
      state: derived,
      retrieval: { events: [{ id: 'evt_solid' }, { id: 'evt_poison' }], threads: [], stance: '' },
      store,
    });
    assert.deepEqual(compiled.injectedItemIds.events, ['evt_solid'], '仅真记忆可被编译注入，投毒条目必须 0 注入');
    return '真记忆保持 confirmed，无证据提议单独隔离';
  });

  await testCase('A4', '休眠（dormant）线程强相关重唤醒（平时静默省预算，提及核心信物时本地与LLM双通道均可唤醒）', async () => {
    const store = createEmptyLedgerStore();
    const chat = [];
    for (let i = 0; i < 70; i++) {
      chat.push({ name: i % 2 === 0 ? '苏清寒' : '陆沉', is_user: i % 2 === 1, swipe_id: 0, swipes: [`第 ${i} 楼旅途闲谈。`] });
    }
    const path = buildVisiblePath(chat);

    // Plant a low-importance thread at floor 2 -> after 68 floors unmentioned, foldState ages it to 'dormant'
    store.ops[path[2].branchUid] = {
      baseFp: computeFingerprint(path[2].cleanText),
      new_threads: [{
        id: 'th_wooden_comb',
        kind: 'unfinished_action',
        owners: ['苏清寒', '陆沉'],
        importance: 2,
        context: '断成两截的檀木梳子收在锦囊里还没找木匠修补',
        resolve_condition: '遇到老木匠或重提檀木梳子时',
        status: 'open',
      }],
    };

    const derived = foldState(path, store);
    const combThread = derived.threads.find(t => t.id === 'th_wooden_comb');
    assert.equal(combThread.status, 'dormant', '超过 45 楼未提及的低优线程应进入 dormant');

    // Unrelated query -> dormant thread stays silent
    const unrelatedRet = localRetrieve('前面山道好像有客栈，我们去歇脚吧。', derived);
    assert.ok(!unrelatedRet.threads.some(t => t.id === 'th_wooden_comb'), '无关话题下 dormant 线程保持静默');

    // Strongly matching query -> BOTH localRetrieve AND runRetrieverAgent wake it up, and compiler renders it!
    const wakeQuery = '镇口正好有一家手艺极好的老木匠铺，把锦囊里那把断成两截的檀木梳子拿出来修补好吧？';
    const localWake = localRetrieve(wakeQuery, derived);
    assert.ok(localWake.threads.some(t => t.id === 'th_wooden_comb'), '强相关时本地检索必须唤醒 dormant 线程');

    let sawInRetrieverPrompt = false;
    const llmWake = await runRetrieverAgent({
      userMessageText: wakeQuery,
      state: derived,
      store,
      forceLLM: true,
      apiConfig: {
        customTransport: async ({ userPrompt }) => {
          sawInRetrieverPrompt = userPrompt.includes('th_wooden_comb') && userPrompt.includes('dormant');
          return { events: [], threads: [{ id: 'th_wooden_comb', reason: '遇到老木匠且提及檀木梳子' }], stance: '' };
        },
      },
    });
    assert.ok(sawInRetrieverPrompt, '强匹配的 dormant 线程必须送入 Retriever 候选池');
    assert.ok(llmWake.threads.some(t => t.id === 'th_wooden_comb'), 'Retriever 返回的 dormant 线程 ID 必须被放行');

    const compWake = compileMemoryPrompts({ state: derived, retrieval: llmWake, store });
    assert.ok(compWake.dynamicPrompt.includes('沉寂已久') && compWake.dynamicPrompt.includes('檀木梳子'));
    return '休眠静默与强匹配重唤醒闭环通过';
  });

  /* ---------------------------------------------------------------------- */
  console.log('\n🔌 组二：真实传输重试/超时与 index.js 宿主全链路集成测试 (A5 ~ A6)');

  await testCase('A5', 'callSecondaryLLM 真实重试次数、指数退避与挂起超时熔断实测', async () => {
    // 1. Fail twice, succeed on 3rd attempt (maxRetries = 2 -> total 3 attempts)
    let attempts = 0;
    const res = await callSecondaryLLM({
      role: 'retriever',
      systemPrompt: 'test',
      userPrompt: 'test',
      apiConfig: {
        maxRetries: 2,
        backoffBaseMs: 8,
        timeoutMs: 500,
        customTransport: async () => {
          attempts++;
          if (attempts < 3) throw new Error(`Simulated HTTP 503 #${attempts}`);
          return '{"events":[],"threads":[],"stance":"第3次重试成功"}';
        },
      },
    });
    assert.equal(attempts, 3, 'maxRetries=2 失败两次时必须精确执行 3 次尝试');
    assert.equal(res.stance, '第3次重试成功');

    // 2. Hanging transport timeout enforcement (timeoutMs = 30ms, maxRetries = 1 -> 2 attempts then LLM_TIMEOUT)
    let hangAttempts = 0;
    const t0 = performance.now();
    await assert.rejects(
      () =>
        callSecondaryLLM({
          role: 'retriever',
          systemPrompt: 'test',
          userPrompt: 'test',
          apiConfig: {
            maxRetries: 1,
            backoffBaseMs: 5,
            timeoutMs: 30,
            customTransport: () => {
              hangAttempts++;
              return new Promise(() => {}); // Never resolves!
            },
          },
        }),
      /LLM_TIMEOUT/,
    );
    const dt = performance.now() - t0;
    assert.equal(hangAttempts, 2, '挂起超时在 maxRetries=1 下必须尝试 2 次后熔断');
    assert.ok(dt < 400, `超时熔断必须在短时间内返回，实测 ${dt.toFixed(1)}ms`);
    return `重试=${attempts}次成功, 死锁熔断=${dt.toFixed(0)}ms (${hangAttempts}次尝试)`;
  });

  await testCase('A6', 'index.js 真机级集成：0楼防抢跑、断网次轮真补提、切卡防脏写、无 setExtensionPrompt 时零污染 ctx.chat', async () => {
    resetRuntimeForTests();
    const host = createMockSTHost({ withSetExtensionPrompt: true });
    globalThis.SillyTavern = { getContext: () => host.ctx };
    initExtension();

    let bootstrapCalls = 0;
    let archivistCalls = 0;
    let simulateOutage = false;

    host.ctx.extensionSettings.arcLedger = {
      enabled: true,
      injectionDepth: 1,
      customTokenBudget: 0,
      mvuDedup: true,
      retrieverApi: {
        channel: 'direct',
        backoffBaseMs: 5,
        maxRetries: 1,
        customTransport: async ({ role, userPrompt }) => {
          if (simulateOutage) throw new Error('HTTP 502 Outage');
          if (role === 'bootstrap') {
            bootstrapCalls++;
            const p = JSON.parse(userPrompt);
            return {
              characters: [{ id: 'char_su', name: '苏清寒', in_scene: true, stages: [{ label: '古刹初识', from_event: 'evt_b1' }] }],
              new_events: [{ id: 'evt_b1', category: '情感互动', summary: `开场：${p.openingGreeting.slice(0, 18)}`, importance: 5, pinned: true }],
            };
          }
          if (role === 'archivist') {
            archivistCalls++;
            return {
              new_events: [{ id: 'evt_turn_archived', category: '约定契约', summary: '归档：陆沉为苏清寒添柴取暖。', quote_refs: ['M0.S1'], importance: 4 }],
            };
          }
          return { events: ['evt_b1'], threads: [], stance: '戒备渐消（关联 evt_b1）', habit_id: null };
        },
      },
      archivistApi: { useSameAsRetriever: true },
    };

    // (1) At Floor 0 (only opening greeting, player swipes greeting 0 -> 1): Bootstrap MUST NOT fire!
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'swipe');
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal'); // Still only floor 0 AI greeting!
    assert.equal(bootstrapCalls, 0, '仅有第0楼开场白或切Swipe时严禁抢跑 Bootstrap');

    // Player selects Greeting #1 (荒山古刹) and sends Floor #1 user message!
    host.ctx.chat[0].swipe_id = 1;
    host.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['我往火堆里添了几根干柴。'] });
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    assert.equal(bootstrapCalls, 1, '玩家发出第 1 条消息后必须触发且仅触发 1 次 Lazy Bootstrap');
    const combinedInjected = `${host.extensionPrompts.arc_ledger_static?.text || ''}\n${host.extensionPrompts.arc_ledger_dynamic?.text || ''}`;
    assert.ok(host.extensionPrompts.arc_ledger_static?.text.includes('古刹初识'), '常驻槽必须在同轮写入角色初始阶段');
    assert.ok(combinedInjected.includes('荒山古刹'), '同轮注入内容必须锁定玩家选定的第2个古刹开场白');

    // (2) Outage on Turn 2 -> fails gracefully; Turn 3 restores API -> automatically catches up unextracted Floor 1 & 2!
    host.ctx.chat.push({ name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['苏清寒微一点头：“多谢。”'] });
    simulateOutage = true;
    host.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['雨好像小些了。'] });
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    await awaitPendingArchivist();
    assert.equal(Object.keys(host.chatsById.chat_A.metadata.arcLedger.ops).length, 0, '断网期间归档失败不写入残缺 op');

    // API recovers on next user message -> must automatically catch up Floor 1..3!
    simulateOutage = false;
    host.ctx.chat.push({ name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['她望向庙外夜色。'] });
    host.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['明天一早我们下山吧。'] });
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    await awaitPendingArchivist();
    assert.ok(archivistCalls >= 1 && Object.keys(host.chatsById.chat_A.metadata.arcLedger.ops).length >= 4, 'API恢复后必须自动补提此前漏掉的楼层');

    // (3) Real commit-path race test: trigger interceptor on chat_A, switch to chat_B while Archivist is mid-flight!
    host.ctx.chat.push({ name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['慢速归档测试回复。'] });
    host.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['触发后台慢归档后立刻切卡！'] });

    let releaseSlowArchivist;
    const slowGate = new Promise(r => { releaseSlowArchivist = r; });
    host.ctx.extensionSettings.arcLedger.retrieverApi.customTransport = async ({ role }) => {
      if (role === 'archivist') {
        await slowGate;
        return { new_events: [{ id: 'evt_cross_leak', summary: '绝不能串进 chat_B 的事件' }] };
      }
      return { events: [], threads: [], stance: '' };
    };

    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    // Switch active chat to chat_B WHILE triggerParallelArchivist is suspended in flight!
    host.switchChat('chat_B');
    releaseSlowArchivist();
    await awaitPendingArchivist();

    const chatBOps = host.chatsById.chat_B.metadata?.arcLedger?.ops || {};
    assert.equal(Object.keys(chatBOps).length, 0, '真实写入路径下切卡必须 100% 阻断向新卡 chat_B 脏写');

    // (4) Fallback safety when setExtensionPrompt is missing: ctx.chat MUST NEVER be permanently mutated!
    const hostNoPromptApi = createMockSTHost({ withSetExtensionPrompt: false });
    hostNoPromptApi.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['你好。'] });
    hostNoPromptApi.ctx.extensionSettings.arcLedger = {
      enabled: true,
      injectionDepth: 1,
      retrieverApi: {
        channel: 'direct',
        customTransport: async () => ({
          characters: [{ id: 'c1', name: '苏清寒', in_scene: true }],
          new_events: [{ id: 'e1', summary: '初见', pinned: true, importance: 5 }],
          events: ['e1'],
          threads: [],
          stance: '平静注视',
        }),
      },
      archivistApi: { useSameAsRetriever: true },
    };
    globalThis.SillyTavern = { getContext: () => hostNoPromptApi.ctx };
    const origLen = hostNoPromptApi.ctx.chat.length;
    // Pass live ctx.chat reference directly (worst-case ST behavior)
    await globalThis.arcLedgerGenerateInterceptor(hostNoPromptApi.ctx.chat, 32000, () => {}, 'normal');
    await awaitPendingArchivist();
    assert.equal(hostNoPromptApi.ctx.chat.length, origLen, '传入持久 ctx.chat 引用时严禁插入永久 system 消息污染历史');

    // Pass shallow clone (ephemeral prompt array) -> clone gets cue, ctx.chat stays untouched!
    const promptClone = [...hostNoPromptApi.ctx.chat];
    await globalThis.arcLedgerGenerateInterceptor(promptClone, 32000, () => {}, 'normal');
    await awaitPendingArchivist();
    assert.equal(hostNoPromptApi.ctx.chat.length, origLen, '浅拷贝注入时原始 ctx.chat 依然保持 0 污染');
    assert.ok(promptClone.length >= origLen);

    resetRuntimeForTests();
    return '0楼防抢跑 + 断网真补提 + 切卡0脏写 + ctx.chat零污染全部通过';
  });

  /* ---------------------------------------------------------------------- */
  console.log('\n🧪 组三：语义反转编辑、真实百万字体积性能与边界健壮性测试 (A7 ~ A9)');

  await testCase('A7', '低变动率语义反转编辑（120字长句仅将“答应”改为“拒绝”，变动 3.1% < 15% 仍精准失效整批记忆）', async () => {
    const store = createEmptyLedgerStore();
    const originalReply =
      '夜雨淅沥敲打着窗棂，苏清寒沉默良久，将擦拭干净的长剑重新收入鞘中，抬眸看着你的眼睛轻声说道：“既然你心意已决，明日一早我便答应随你同去临安城走这一遭。”说完她转身吹灭了桌上的残烛。';
    const chat = [
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['开场。'] },
      { name: '苏清寒', is_user: false, swipe_id: 0, swipes: [originalReply] },
      { name: '陆沉', is_user: true, swipe_id: 0, swipes: ['那我先去收拾行囊。'] },
    ];
    const p0 = buildVisiblePath(chat);

    const quotedSentence = '夜雨淅沥敲打着窗棂，苏清寒沉默良久，将擦拭干净的长剑重新收入鞘中，抬眸看着你的眼睛轻声说道：“既然你心意已决，明日一早我便答应随你同去临安城走这一遭。”';
    // Simulate a multi-message batch [Floor 1, Floor 2] anchored on Floor 2!
    store.ops[p0[1].branchUid] = {
      createdAt: Date.now(),
      baseFp: computeFingerprint(p0[1].cleanText),
      citedQuotes: [quotedSentence],
      mergedInto: p0[2].branchUid,
    };
    store.ops[p0[2].branchUid] = {
      createdAt: Date.now(),
      baseFp: computeFingerprint(p0[2].cleanText),
      new_events: [{
        id: 'evt_agree_linan',
        category: '约定契约',
        summary: '苏清寒答应明日随陆沉同赴临安城。',
        quotes: [{ branchUid: p0[1].branchUid, speaker: '苏清寒', text: quotedSentence, verified: true }],
        importance: 5,
      }],
    };

    // Edit 1: Harmless typo tweak outside cited sentence ("吹灭了桌上的残烛" -> "吹熄了桌上的残烛") -> keeps memory!
    chat[1].swipes[0] = originalReply.replace('吹灭了桌上的残烛', '吹熄了桌上的残烛');
    const stAfterTypo = foldState(buildVisiblePath(chat), store);
    assert.ok(stAfterTypo.events.some(e => e.id === 'evt_agree_linan'), '非引用句微调错字应保留已提取记忆');

    // Edit 2: Flip "答应" -> "拒绝" inside Floor 1 (overall change ratio ~2%, way below 15%, and on non-anchor member!)
    const flippedReply = originalReply.replace('答应随你同去', '拒绝随你同去');
    const flipRatio = computeChangeRatio(originalReply, flippedReply);
    assert.ok(flipRatio < 0.05, `测试前提：变动率必须远小于15%（实测 ${(flipRatio * 100).toFixed(1)}%）`);

    chat[1].swipes[0] = flippedReply;
    const stAfterFlip = foldState(buildVisiblePath(chat), store);
    assert.ok(!stAfterFlip.events.some(e => e.id === 'evt_agree_linan'), '引用句发生“答应->拒绝”修改时必须连带整批失效撤除旧记忆');
    assert.equal(stAfterFlip.invalidatedItems.length, 2, '同批次的 Floor 1 与锚点 Floor 2 必须一并标为待重提');
    return `反转变动率仅 ${(flipRatio * 100).toFixed(1)}%，成功整批失效撤回旧事件`;
  });

  await testCase('A8', '真实长文本规模基准（1500楼 × 每楼 ~820 字 = 123万字对话：实测指纹存储体积与端到端全链路耗时）', async () => {
    const store = createEmptyLedgerStore('romance');
    const chat = [];
    const baseParagraph =
      '廊下风灯在夜雨里轻轻摇晃，檐角滴水落在青石阶上溅起细碎凉意。苏清寒解下沾湿的披风搭在竹架旁，目光掠过案头摊开的舆图与半卷旧剑谱，语气虽仍带着几分清冷克制，却比初见时少了许多锋芒与疏离。';

    for (let i = 0; i < 1500; i++) {
      // ~820 Chinese characters per message (~1.23M chars total across 1500 floors!)
      const longText = `[#${i}楼] ` + Array.from({ length: 9 }, (_, k) => `${baseParagraph}(段落${i}_${k})`).join('');
      chat.push({
        name: i % 2 === 0 ? '苏清寒' : '陆沉',
        is_user: i % 2 === 1,
        swipe_id: 0,
        swipes: [longText],
      });
    }

    const initPath = buildVisiblePath(chat);
    for (let i = 1; i < 1500; i++) {
      const fp = computeFingerprint(initPath[i].cleanText);
      if (i % 2 === 0 && i <= 1300) {
        store.ops[initPath[i].branchUid] = {
          createdAt: i,
          baseFp: fp,
          new_events: [{
            id: `evt_real_${i}`,
            category: i % 4 === 0 ? '情感互动' : '生活点滴',
            floor_hint: i,
            summary: `第 ${i} 楼纪事：夜雨廊下共商南下行止并检视旧剑谱线索。`,
            actors: ['苏清寒', '陆沉'],
            known_by: ['苏清寒', '陆沉'],
            quotes: [{ branchUid: initPath[i].branchUid, speaker: '苏清寒', text: '语气虽仍带着几分清冷克制，却比初见时少了许多锋芒与疏离。', verified: true }],
            cues: { entities: [`舆图_${i % 30}`], motifs: ['夜雨独处'] },
            importance: (i % 5) + 1,
          }],
        };
      } else {
        store.ops[initPath[i].branchUid] = {
          createdAt: i,
          baseFp: fp,
          mergedInto: initPath[Math.min(1499, i + 1)].branchUid,
        };
      }
    }

    const rawChatBytes = Buffer.byteLength(JSON.stringify(chat));
    const storeBytes = Buffer.byteLength(JSON.stringify(store));

    // Honest end-to-end timing: buildVisiblePath (normalizing + hashing 1.23M chars!) + foldState + localRetrieve + compileMemoryPrompts
    const t0 = performance.now();
    const fullPath = buildVisiblePath(chat);
    const tPath = performance.now();
    const derived = foldState(fullPath, store);
    const tFold = performance.now();
    const ret = localRetrieve('夜雨里看看案头那份舆图吧', derived);
    const compiled = compileMemoryPrompts({ state: derived, retrieval: ret, store, tokenBudget: 1800 });
    const tEnd = performance.now();

    const storeMB = storeBytes / (1024 * 1024);
    const rawChatMB = rawChatBytes / (1024 * 1024);
    const totalE2EMs = tEnd - t0;

    assert.equal(derived.events.length, 650);
    assert.ok(storeMB < 1.8, `定长指纹应避免复制3.6MB原文，实测 store=${storeMB.toFixed(2)}MB (原聊天=${rawChatMB.toFixed(2)}MB)`);
    assert.ok(totalE2EMs < 250, `123万字全链路(含文本清洗哈希+折叠+检索+编译)应保持流畅，实测 ${totalE2EMs.toFixed(1)}ms`);
    assert.ok(compiled.totalTokens <= 1800);

    return `原文=${rawChatMB.toFixed(2)}MB -> 账本=${(storeBytes / 1024).toFixed(0)}KB | 端到端=${totalE2EMs.toFixed(1)}ms (路径哈希=${(tPath - t0).toFixed(1)}ms, 折叠=${(tFold - tPath).toFixed(1)}ms)`;
  });

  await testCase('A9', '换措辞重叠去重 vs 日常保留、删 Swipe 下标自动迁移、脏 Schema 清洗、MVU 精确差值与多语种无损切句', async () => {
    // (1) Paraphrased adjacent-window duplicate (similarity ~0.40) merges, while recurring training on floor 4 & 12 stays separate!
    const store = createEmptyLedgerStore();
    const chat = Array.from({ length: 20 }, (_, i) => ({
      name: i % 2 === 0 ? '苏清寒' : '陆沉',
      is_user: i % 2 === 1,
      swipe_id: 0,
      swipes: [`消息 #${i}`],
    }));
    const path = buildVisiblePath(chat);
    const sharedQuote = { branchUid: path[2].branchUid, speaker: '苏清寒', text: '这枚青玉剑穗你贴身收好。', verified: true };

    store.ops[path[2].branchUid] = {
      baseFp: computeFingerprint(path[2].cleanText),
      new_events: [{
        id: 'evt_dup_a',
        category: '情感互动',
        floor_hint: 2,
        summary: '苏清寒将贴身青玉剑穗赠予陆沉留作信物。',
        quotes: [sharedQuote],
        cues: { entities: ['青玉剑穗'], motifs: ['定情赠礼'] },
        importance: 4,
      }],
    };
    store.ops[path[3].branchUid] = {
      baseFp: computeFingerprint(path[3].cleanText),
      new_events: [{
        id: 'evt_dup_b',
        category: '情感互动',
        floor_hint: 3,
        // Paraphrased wording (low bigram similarity!) for the exact same moment
        summary: '临别之际陆沉获赠师姐的随身玉穗，嘱咐妥善保管。',
        quotes: [sharedQuote],
        cues: { entities: ['青玉剑穗'], motifs: ['定情赠礼'] },
        importance: 5,
      }],
    };
    // Two distinct sword-practice days on floor 6 and floor 14 -> MUST NOT merge!
    store.ops[path[6].branchUid] = {
      baseFp: computeFingerprint(path[6].cleanText),
      new_events: [{ id: 'evt_prac_1', category: '生活点滴', floor_hint: 6, summary: '清晨两人在后山竹林对练剑法两个时辰。', quotes: [], importance: 3 }],
    };
    store.ops[path[14].branchUid] = {
      baseFp: computeFingerprint(path[14].cleanText),
      new_events: [{ id: 'evt_prac_2', category: '生活点滴', floor_hint: 14, summary: '清晨两人在后山竹林对练剑法三个时辰。', quotes: [], importance: 3 }],
    };

    const preState = foldState(path, store);
    const maint = await runMaintenancePass({ chat, visiblePath: path, state: preState, store });
    const postState = foldState(path, store);
    const activeIds = postState.events.filter(e => !e.superseded_by).map(e => e.id);

    assert.equal(maint.dedupedEvents, 1, '换措辞的相邻同源事件必须精准合并');
    assert.ok(!activeIds.includes('evt_dup_a') && activeIds.includes('evt_dup_b'));
    assert.ok(activeIds.includes('evt_prac_1') && activeIds.includes('evt_prac_2'), '不同楼层的相似练剑日常绝不可误吞');

    // (2) Swipe deletion index shift: [Swipe0, Swipe1(has uid), Swipe2] -> delete Swipe0 -> former Swipe1 is now at index 0!
    const swipeMsg = {
      name: '苏清寒',
      is_user: false,
      swipe_id: 1,
      swipes: ['废稿分支0', '保留的精修分支1：月下独酌。', '备选分支2'],
    };
    ensureBranchKey(swipeMsg, 0);
    const keptKeyBefore = ensureBranchKey(swipeMsg, 1);
    ensureBranchKey(swipeMsg, 2);
    // Simulate user deleting Swipe 0 so swipes array shifts left!
    swipeMsg.swipes.splice(0, 1);
    swipeMsg.swipe_id = 0;
    const keptKeyAfter = ensureBranchKey(swipeMsg, 0);
    assert.equal(keptKeyAfter.branchUid, keptKeyBefore.branchUid, '删除前序 Swipe 导致下标左移后，原分支 branchUid 必须按内容哈希无损跟移');

    // (3) Hostile malformed LLM output sanitization
    const dirty = sanitizeOpPayload({
      new_events: [
        null,
        'bad_item',
        { id: 999, category: '乱编的非法分类', summary: '  合法事件摘要  ', actors: '非数组脏字段', importance: 99 },
      ],
      new_threads: [{ id: '', kind: '非法类型', context: '挂起悬念', importance: -5 }],
      characters: [null, { name: '苏清寒', habits: 'not_an_array' }],
      table_updates: 'bad',
    });
    assert.equal(dirty.new_events.length, 1);
    assert.equal(dirty.new_events[0].category, '生活点滴');
    assert.equal(dirty.new_events[0].importance, 5);
    assert.deepEqual(dirty.new_events[0].actors, []);
    assert.equal(dirty.new_threads[0].kind, 'unfinished_action');
    assert.equal(dirty.new_threads[0].importance, 1);

    // (4) Exact MVU numeric delta value assertion
    const deltas = computeMvuDeltas(
      { companions: { SuQinghan: { Affection: 30 } } },
      { companions: { SuQinghan: { Affection: 69 } } },
    );
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0].before, 30);
    assert.equal(deltas[0].after, 69);
    assert.ok(deltas[0].formatted.includes('+39'), '差值数值必须精确等于 +39');

    // (5) Edge-case lossless sentence splitting (no punctuation, ellipsis, English quotes, CJK brackets)
    const trickySamples = [
      '没有标点的单行短文本',
      '“……你真的不走？”她轻声问。随后转过身去',
      'She whispered, "Wait for me!" Then the door closed.',
      '（雨声渐歇。）「明日再议！」',
    ];
    for (const sample of trickySamples) {
      const parts = splitIntoSentences(sample);
      assert.ok(parts.length >= 1);
      const rejoined = parts.join('').replace(/\s+/g, '');
      assert.equal(rejoined, sample.replace(/\s+/g, ''), `切句不得丢失任何字符或引号: ${sample}`);
    }

    return '换措辞去重 + Swipe左移保键 + 脏JSON清洗 + 精确Delta + 无损切句全通过';
  });

  await testCase('A10', '最小骨架收口校验：Bootstrap模板与自定义分类生效、群聊连发去重、导入包校验、UI零死按钮检查', async () => {
    resetRuntimeForTests();
    const host = createMockSTHost({ withSetExtensionPrompt: true });
    globalThis.SillyTavern = { getContext: () => host.ctx };
    initExtension();

    let retrieverCalls = 0;
    host.ctx.extensionSettings.arcLedger = {
      enabled: true,
      injectionDepth: 1,
      customTokenBudget: 0,
      mvuDedup: true,
      retrieverApi: {
        channel: 'direct',
        customTransport: async ({ role }) => {
          if (role === 'bootstrap') {
            return {
              template_id: 'rpg',
              custom_categories: ['宗门暗线'],
              characters: [{ id: 'c1', name: '苏清寒', in_scene: true }],
              new_events: Array.from({ length: 45 }, (_, idx) => ({
                id: `evt_init_${idx}`,
                category: '宗门暗线',
                summary: `初始背景节点 #${idx}`,
                importance: 3,
              })),
            };
          }
          if (role === 'retriever') {
            retrieverCalls++;
            return { events: ['evt_init_0'], threads: [], stance: '群聊观察中（关联 evt_init_0）', habit_id: null };
          }
          return { new_events: [] };
        },
      },
      archivistApi: { useSameAsRetriever: true },
    };

    host.ctx.chat.push({ name: '陆沉', is_user: true, swipe_id: 0, swipes: ['各位师兄弟怎么看这件事？'] });
    // Simulate Group Chat: 3 AI characters respond sequentially to the SAME user message!
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    host.ctx.chat.push({ name: '苏清寒', is_user: false, swipe_id: 0, swipes: ['我以为此事尚有蹊跷。'] });
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    host.ctx.chat.push({ name: '大师兄', is_user: false, swipe_id: 0, swipes: ['清寒言之有理。'] });
    await globalThis.arcLedgerGenerateInterceptor(host.ctx.chat, 32000, () => {}, 'normal');
    await awaitPendingArchivist();

    const stStore = host.chatsById.chat_A.metadata.arcLedger;
    assert.equal(stStore.stateTableSchema.templateId, 'rpg', 'Bootstrap 返回的 template_id 必须生效');
    assert.ok(stStore.categories.includes('宗门暗线'), 'Bootstrap 返回的 custom_categories 必须并入分类表');
    assert.equal(retrieverCalls, 1, '群聊同一用户消息连续触发 3 次生成时，检索员只应调用 1 次');

    // Import pack validation
    assert.throws(() => validateImportedLedgerPack('{broken json'), /合法 JSON/);
    assert.throws(() => validateImportedLedgerPack('{"foo": 1}'), /ops/);
    const hydrated = validateImportedLedgerPack('{"ops": {}}');
    assert.ok(hydrated.overrides && hydrated.stateTableSchema, '导入精简包应自动补齐默认字段');

    // Static dead-button guard on index.js
    const indexSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    for (const sel of ['.arc-th-ctx', '.arc-th-cond', '.arc-char-mask', '.arc-char-desire', '.arc-char-scene', '#arc-tpl-switch', '.arc-lock-row']) {
      assert.ok(indexSrc.includes(`querySelectorAll('${sel}')`) || indexSrc.includes(`querySelector('${sel}')`), `UI 控件 ${sel} 必须绑定事件监听器`);
    }

    resetRuntimeForTests();
    return `群聊3连触发仅调检索1次, 模板=${stStore.stateTableSchema.templateId}, 7项UI控件全部已绑事件`;
  });

  console.log('\n======================================================================');
  console.log(`📋 对抗性验证汇总: 共 ${total} 大项复合测试 | 通过 ${passed} | 失败 ${failures.length}`);
  console.log('======================================================================\n');

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

runAll().catch(err => {
  console.error('对抗测试运行崩溃:', err);
  process.exitCode = 1;
});
