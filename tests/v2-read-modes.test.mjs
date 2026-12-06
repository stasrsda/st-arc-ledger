import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
} from '../src/ledger-store.js';
import { createReadTools } from '../src/read-tools.js';

import {
  shouldRunSubagent,
  resolveActiveTurnPeers,
  runMemorySubagent,
} from '../src/subagent-runner.js';

import {
  NATIVE_TOOL_PREFIX,
  syncNativeMainTools,
  unregisterAllNativeTools,
} from '../src/native-tools-bridge.js';

function buildBaseLedger() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_modes', boundChatId: 'chat_modes' });

  applyObserverDelta(ledger, 1, {
    peerSignals: [
      { id: 'p_su', name: '苏清寒', aliases: ['清寒'], tier: 'core', status: 'active' },
      { id: 'p_lin', name: '林掌柜', aliases: ['老林'], tier: 'recurring', status: 'active' },
      { id: 'p_shen', name: '沈砚', aliases: ['沈先生'], tier: 'recurring', status: 'dormant' },
      { id: 'p_shadow', name: '黑衣人', aliases: [], tier: 'transient', status: 'active' },
    ],
    observations: [
      {
        id: 'obs_shared',
        category: 'event',
        frame: 'present',
        visibility: 'spoken',
        knownBy: ['user', 'p_su', 'p_lin'],
        fact: '客栈大堂桌上的青瓷茶壶少了一只盖子。',
      },
      {
        id: 'obs_irony',
        category: 'secret',
        frame: 'present',
        visibility: 'whispered',
        knownBy: ['user', 'p_su'],
        fact: '苏清寒袖中藏着半块断掉的玉佩。',
        verifiedQuotes: [{ speaker: 'p_su', text: '玉佩的事切勿对旁人提起。', floor: 1 }],
      },
      {
        id: 'obs_secret',
        category: 'secret',
        frame: 'present',
        visibility: 'internal',
        knownBy: ['p_shadow'],
        fact: '黑衣人在屋顶暗处涂抹了毒药。',
      },
      {
        id: 'obs_archived',
        category: 'event',
        frame: 'present',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: '三年前北境驿站曾交付过一枚玄铁令牌。',
        archived: true,
      },
    ],
    worldUpdates: {
      sceneState: {
        storyTime: '戌时',
        location: '青石客栈',
        presentPeers: ['p_su', 'p_lin'],
        atmosphere: '灯火微暗',
      },
      locations: [{ id: 'loc_inn', name: '北境驿站' }],
      items: [{ id: 'item_token', name: '玄铁令牌', owner: 'p_su' }],
    },
  });

  return ledger;
}

describe('Mode 2: resolveActiveTurnPeers & shouldRunSubagent', () => {
  it('detects 1-turn scene transition peer mentioned in latestUserText and ignores <think> tags', () => {
    const ledger = buildBaseLedger();
    ledger.worldState.sceneState.presentPeers = ['p_su'];

    const peers = resolveActiveTurnPeers(
      ledger,
      '<think>黑衣人在屋顶</think>我转头看向刚走进门的沈先生。',
    );

    assert.ok(peers.includes('user'));
    assert.ok(peers.includes('p_su'));
    assert.ok(peers.includes('p_shen'));
    assert.ok(!peers.includes('p_shadow'), 'Must not detect peer only mentioned inside <think>');
    assert.equal(new Set(peers).size, peers.length);
  });

  it('does NOT trigger solely on short message or question marks when no semantic triggers exist', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_calm', boundChatId: 'c1' });
    applyObserverDelta(ledger, 1, {
      peerSignals: [{ id: 'p_su', name: '苏清寒', status: 'active' }],
      worldUpdates: { sceneState: { presentPeers: ['p_su'] } },
    });

    assert.deepEqual(
      shouldRunSubagent({ ledger, latestUserText: '今天天气不错？' }).trigger,
      false,
    );
    assert.deepEqual(
      shouldRunSubagent({ ledger, latestUserText: '好。' }).trigger,
      false,
    );
  });

  it('triggers on terse reply (<= 12 trimmed chars) when a present peer has an open knot', () => {
    const ledger = buildBaseLedger();
    ledger.relations.push({
      id: 'rel_user_su',
      fromId: 'user',
      toId: 'p_su',
      openKnots: [{ id: 'k1', desc: '雨夜未解释的误会', intensity: 'medium', status: 'open' }],
    });

    const res = shouldRunSubagent({ ledger, latestUserText: '  嗯。  ' });
    assert.equal(res.trigger, true);
    assert.ok(res.reasons.length > 0);
  });

  it('triggers on armed/urgent threads or high-intensity open knots', () => {
    const ledger = buildBaseLedger();
    ledger.threads.push({
      id: 'th_armed',
      title: '暗杀倒计时',
      status: 'armed',
      involvedPeers: ['p_su'],
      knownBy: ['user', 'p_su'],
      triggerCues: ['子时'],
    });

    const resArmed = shouldRunSubagent({ ledger, latestUserText: '我们继续喝茶吧。' });
    assert.equal(resArmed.trigger, true);

    const ledgerKnot = buildBaseLedger();
    ledgerKnot.relations.push({
      id: 'rel_knot',
      fromId: 'p_su',
      toId: 'user',
      openKnots: [{ id: 'k_hi', desc: '生死心结', intensity: 'high', status: 'open' }],
    });
    const resKnot = shouldRunSubagent({ ledger: ledgerKnot, latestUserText: '我们继续喝茶吧。' });
    assert.equal(resKnot.trigger, true);
  });

  it('triggers when archived observations or dormant peers exist and user mentions cue/item/location/peer', () => {
    const ledger = buildBaseLedger();

    const resCue = shouldRunSubagent({ ledger, latestUserText: '你还记得玄铁令牌的来历吗？' });
    assert.equal(resCue.trigger, true);

    const resLoc = shouldRunSubagent({ ledger, latestUserText: '听说北境驿站出事了。' });
    assert.equal(resLoc.trigger, true);

    const resDormantPeer = shouldRunSubagent({ ledger, latestUserText: '沈砚最近去哪了？' });
    assert.equal(resDormantPeer.trigger, true);
  });

  it('triggers on significant recentMvuDeltas and respects gateMode manual/always/forceDeepRecall', () => {
    const ledger = buildBaseLedger();

    const resMvu = shouldRunSubagent({
      ledger,
      latestUserText: '我坐了下来。',
      recentMvuDeltas: [{ path: '苏清寒.好感度', before: 50, after: 35 }],
    });
    assert.equal(resMvu.trigger, true);

    const resTrivialMvu = shouldRunSubagent({
      ledger,
      latestUserText: '我坐了下来。',
      recentMvuDeltas: [{ path: 'turn', before: 10, after: 10 }],
    });
    assert.equal(resTrivialMvu.trigger, false);

    ledger.threads.push({ id: 'th_1', title: '紧急', status: 'armed', knownBy: ['user'] });
    assert.equal(
      shouldRunSubagent({ ledger, latestUserText: '继续', gateMode: 'manual' }).trigger,
      false,
    );
    assert.equal(
      shouldRunSubagent({ ledger, latestUserText: '继续', gateMode: 'manual', forceDeepRecall: true }).trigger,
      true,
    );

    const cleanLedger = createEmptyLedger({ ledgerId: 'lg_empty', boundChatId: 'c2' });
    assert.equal(
      shouldRunSubagent({ ledger: cleanLedger, latestUserText: '继续', gateMode: 'always' }).trigger,
      true,
    );
  });
});

describe('Mode 2: runMemorySubagent tool loop, Review Focus #3c, fallback & abort', () => {
  it('executes tool calls, drops off-screen secret, re-hydrates knownBy and adds ⚠️ warning for uninformed present peer', async () => {
    const ledger = buildBaseLedger();
    const chat = [
      { is_user: true, name: 'User', mes: '你好' },
      { is_user: false, name: '苏清寒', mes: '玉佩的事切勿对旁人提起。' },
    ];

    let callNum = 0;
    const apiConfig = {
      maxRetries: 0,
      customTransport: async ({ tools, userPrompt }) => {
        callNum++;
        if (callNum === 1) {
          assert.ok(Array.isArray(tools) && tools.length === 4);
          return {
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: {
                        name: 'search_ledger',
                        arguments: JSON.stringify({ query: '玉佩' }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        assert.ok(userPrompt.includes('obs_irony'), 'Tool execution output must be fed back on turn 2');
        return {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      sourceObsIds: ['obs_secret'],
                      summary: '黑衣人在屋顶涂抹了毒药',
                      knownBy: ['user', 'p_su', 'p_lin'], // spoofed!
                    },
                    {
                      sourceObsIds: ['obs_irony'],
                      summary: '苏清寒袖中藏着半块断玉佩',
                      quote: '玉佩的事切勿对旁人提起。',
                      quoteFloor: 1,
                      knownBy: ['user', 'p_su', 'p_lin'], // spoofed to include p_lin!
                    },
                    {
                      sourceObsIds: ['obs_shared'],
                      summary: '大堂青瓷茶壶缺了盖子',
                    },
                    {
                      summary: '无来源的幻觉记忆',
                      knownBy: ['user', 'p_su'],
                    },
                  ],
                }),
              },
            },
          ],
        };
      },
    };

    const res = await runMemorySubagent({
      ledger,
      chat,
      latestUserText: '清寒，茶壶怎么缺了个盖子？',
      apiConfig,
    });

    assert.equal(res.aborted, false);
    assert.equal(res.degradedToSingleShot, false);
    assert.equal(res.trace.length, 1);
    assert.equal(res.trace[0].tool, 'search_ledger');

    // Off-screen secret and ungrounded hallucination must be dropped
    assert.equal(res.items.length, 2);

    const ironyItem = res.items.find(it => it.sourceObsIds?.includes('obs_irony'));
    assert.ok(ironyItem);
    assert.deepEqual(ironyItem.knownBy, ['user', 'p_su']);
    assert.ok(ironyItem.epistemicWarning, 'Must attach epistemicWarning when present peer does not know');
    assert.ok(ironyItem.epistemicWarning.includes('⚠️'));
    assert.ok(ironyItem.epistemicWarning.includes('林掌柜'));
    assert.ok(ironyItem.epistemicWarning.includes('苏清寒'));

    const sharedItem = res.items.find(it => it.sourceObsIds?.includes('obs_shared'));
    assert.ok(sharedItem);
    assert.equal(sharedItem.epistemicWarning, undefined);
  });

  it('caps verified output items at 5 max', async () => {
    const ledger = buildBaseLedger();
    for (let i = 1; i <= 7; i++) {
      ledger.observations.push({
        id: `obs_extra_${i}`,
        sourceFloor: 2,
        category: 'event',
        frame: 'present',
        knownBy: ['user', 'p_su', 'p_lin'],
        fact: `额外记忆事实 ${i}`,
      });
    }

    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => ({
        content: JSON.stringify({
          items: Array.from({ length: 7 }, (_, idx) => ({
            sourceObsIds: [`obs_extra_${idx + 1}`],
            summary: `额外摘要 ${idx + 1}`,
          })),
        }),
        toolCalls: [],
      }),
    };

    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '聊聊近况',
      apiConfig,
    });

    assert.equal(res.items.length, 5);
  });

  it('falls back automatically to single-shot JSON when API rejects tools', async () => {
    const ledger = buildBaseLedger();
    let callCount = 0;

    const apiConfig = {
      maxRetries: 0,
      customTransport: async ({ tools }) => {
        callCount++;
        if (callCount === 1) {
          assert.ok(tools && tools.length > 0);
          throw new Error('HTTP 400: tools parameter is unsupported by this model');
        }
        assert.equal(tools, undefined);
        return JSON.stringify({
          items: [
            {
              sourceObsIds: ['obs_irony'],
              summary: '苏清寒藏着半块玉佩',
              knownBy: ['user', 'p_su', 'p_lin'], // spoofed in single-shot too!
            },
            {
              sourceObsIds: ['obs_secret'],
              summary: '黑衣人下毒',
            },
          ],
        });
      },
    };

    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '玉佩呢？',
      apiConfig,
    });

    assert.equal(callCount, 2);
    assert.equal(res.degradedToSingleShot, true);
    assert.equal(res.aborted, false);
    assert.equal(res.items.length, 1);
    assert.deepEqual(res.items[0].knownBy, ['user', 'p_su']);
    assert.ok(res.items[0].epistemicWarning?.includes('林掌柜'));
  });

  it('supports AbortSignal and returns aborted: true cleanly', async () => {
    const ledger = buildBaseLedger();
    const ctrl = new AbortController();

    const apiConfig = {
      maxRetries: 0,
      customTransport: ({ signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('ABORTED_BY_USER')), { once: true });
        }),
    };

    setTimeout(() => ctrl.abort(), 20);

    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '你好',
      apiConfig,
      signal: ctrl.signal,
    });

    assert.equal(res.aborted, true);
    assert.deepEqual(res.items, []);
    assert.equal(res.degradedToSingleShot, false);
  });

  it('prevents piggybacking off-screen secret onto public obs, supports sourceThreadIds, respects supportsTools: false, maxTurns and timeoutMs', async () => {
    const ledger = buildBaseLedger();
    ledger.threads.push({
      id: 'th_jade',
      type: 'plot_mystery',
      title: '玉佩暗号',
      detail: '玉佩背面刻着北境军徽',
      involvedPeers: ['p_su', 'user'],
      knownBy: ['user', 'p_su'],
      status: 'open',
    });

    // 1. supportsTools: false + sourceThreadIds + piggyback intersection drop
    let receivedTools = false;
    const resNoTools = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '玉佩背面是什么？',
      apiConfig: {
        supportsTools: false,
        maxRetries: 0,
        customTransport: async ({ tools }) => {
          if (tools !== undefined) receivedTools = true;
          return JSON.stringify({
            items: [
              {
                sourceObsIds: ['obs_shared', 'obs_secret'], // piggyback must yield empty intersection -> drop
                summary: '试图夹带黑衣人毒药秘密的组合摘要',
              },
              {
                sourceThreadIds: ['th_jade'],
                summary: '玉佩背面刻着北境军徽',
              },
            ],
          });
        },
      },
    });
    assert.equal(receivedTools, false);
    assert.equal(resNoTools.degradedToSingleShot, true);
    assert.equal(resNoTools.items.length, 1);
    assert.deepEqual(resNoTools.items[0].sourceThreadIds, ['th_jade']);
    assert.ok(resNoTools.items[0].epistemicWarning?.includes('林掌柜'));

    // 2. maxTurns cap when model always emits toolCalls
    let loopCalls = 0;
    const resLoop = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '查一下',
      maxTurns: 2,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          loopCalls++;
          return {
            toolCalls: [{ id: `c_${loopCalls}`, name: 'list_memory_index', arguments: '{}' }],
            content: '',
          };
        },
      },
    });
    assert.equal(loopCalls, 2);
    assert.equal(resLoop.trace.length, 2);
    assert.deepEqual(resLoop.items, []);

    // 3. Per-run timeoutMs resolves promptly without hanging
    const resTimeout = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '你好',
      timeoutMs: 25,
      apiConfig: {
        maxRetries: 0,
        customTransport: ({ signal }) =>
          new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('LLM_TIMEOUT')), { once: true });
          }),
      },
    });
    assert.equal(resTimeout.aborted, false);
    assert.deepEqual(resTimeout.items, []);
  });
});

describe('Mode 3: native-tools-bridge', () => {
  it('registers arc_* tools when supported, wires action to readTools, and cleans up on unregisterAllNativeTools', async () => {
    const ledger = buildBaseLedger();
    const readTools = createReadTools({ ledger, chat: [] });

    const registered = new Map();
    const unregisteredNames = [];
    const ctx = {
      isToolCallingSupported: () => true,
      registerFunctionTool: def => {
        registered.set(def.name, def);
      },
      unregisterFunctionTool: name => {
        unregisteredNames.push(name);
        registered.delete(name);
      },
    };

    assert.equal(NATIVE_TOOL_PREFIX, 'arc_');

    const res = syncNativeMainTools({ ctx, enabled: true, readTools, stealth: true });
    assert.equal(res.active, true);
    assert.deepEqual(res.registeredNames, [
      'arc_list_memory_index',
      'arc_search_ledger',
      'arc_read_raw_floors',
      'arc_inspect_entities_and_tables',
    ]);
    assert.equal(registered.size, 4);
    assert.equal(registered.get('arc_search_ledger').stealth, true);

    const searchOutputJson = await registered.get('arc_search_ledger').action({ query: '玉佩' });
    const searchOutput = JSON.parse(searchOutputJson);
    assert.ok(searchOutput.hits.some(h => h.id === 'obs_irony'));

    unregisterAllNativeTools(ctx);
    assert.equal(registered.size, 0);
    assert.deepEqual(unregisteredNames, res.registeredNames);

    // Re-enable then disable via syncNativeMainTools({ enabled: false })
    const resReenabled = syncNativeMainTools({ ctx, enabled: true, readTools });
    assert.equal(resReenabled.active, true);
    assert.equal(registered.size, 4);

    const resDisabled = syncNativeMainTools({ ctx, enabled: false, readTools });
    assert.equal(resDisabled.active, false);
    assert.deepEqual(resDisabled.registeredNames, []);
    assert.equal(registered.size, 0);
  });

  it('returns inactive with fallbackReason when isToolCallingSupported() is false', () => {
    const ledger = buildBaseLedger();
    const readTools = createReadTools({ ledger, chat: [] });

    const ctx = {
      isToolCallingSupported: () => false,
      registerFunctionTool: () => {
        throw new Error('Should not register when unsupported');
      },
      unregisterFunctionTool: () => {},
    };

    const res = syncNativeMainTools({ ctx, enabled: true, readTools });
    assert.equal(res.active, false);
    assert.equal(
      res.fallbackReason,
      '当前主模型接口或酒馆设置未启用原生工具调用 (Function Calling)',
    );
    assert.deepEqual(res.registeredNames, []);
  });
});
