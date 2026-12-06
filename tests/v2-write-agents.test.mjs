import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  upsertCustomTableSchema,
} from '../src/ledger-store.js';
import {
  buildPerPeerVisibleInput,
  runObserverBatch,
  runDialecticReflector,
} from '../src/write-agents.js';

describe('Observer (Review Focus #3a & Ruling 5)', () => {
  it('verifies verbatim quotes (verified: true) and flags hallucinated quotes (verified: false) against cleaned floor text', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_obs_q', boundChatId: 'chat_1' });
    const chat = [
      {
        name: 'User',
        is_user: true,
        mes: '外面雨这么大，我们今晚在哪落脚？',
      },
      {
        name: '苏清寒',
        is_user: false,
        mes: '<think>内心独白：绝不能让他知道暗格里的密信。</think>苏清寒按住剑柄，低声道：“雨停之前，不要离开客栈。”她随后吹熄了桌上的油灯。',
      },
      {
        name: 'User',
        is_user: true,
        mes: '好，我听你的。',
      },
    ];

    const capturedReqs = [];
    const apiConfig = {
      maxRetries: 0,
      customTransport: async (req) => {
        capturedReqs.push(req);
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  frame: 'present',
                  peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
                  observations: [
                    {
                      id: 'obs_quote_check',
                      frame: 'present',
                      category: 'interaction',
                      visibility: 'spoken',
                      knownBy: ['user', 'p_su'],
                      fact: '苏清寒提醒主角雨停前不要离开客栈。',
                      quoteRefs: ['M0.S1'],
                      quotes: [
                        { speaker: 'p_su', text: '雨停之前，不要离开客栈。' },
                        { speaker: 'p_su', text: '绝不能让他知道暗格里的密信。', verified: true },
                        { speaker: 'p_su', text: '我其实早就对你芳心暗许，绝不会骗你。', verified: true },
                      ],
                    },
                  ],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        };
      },
    };

    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      apiConfig,
    });

    assert.deepEqual(res.processedFloors, [1]);
    assert.deepEqual(res.skippedBySafety, []);
    assert.deepEqual(res.errors, []);
    assert.equal(capturedReqs.length, 1);
    assert.equal(capturedReqs[0].returnRawChoice, true);

    const obs = ledger.observations.find(o => o.id === 'obs_quote_check');
    assert.ok(obs, 'Observation should be stored');
    assert.ok(Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.length >= 3);

    const verbatimQuote = obs.verifiedQuotes.find(q => q.text.includes('雨停之前，不要离开客栈'));
    assert.ok(verbatimQuote, 'Verbatim quote should exist');
    assert.equal(verbatimQuote.verified, true);

    const thinkQuote = obs.verifiedQuotes.find(q => q.text.includes('暗格里的密信'));
    assert.ok(thinkQuote, 'Stripped <think> quote should be flagged unverified');
    assert.equal(thinkQuote.verified, false);

    const hallucinatedQuote = obs.verifiedQuotes.find(q => q.text.includes('芳心暗许'));
    assert.ok(hallucinatedQuote, 'Hallucinated quote should exist with verified: false');
    assert.equal(hallucinatedQuote.verified, false);
  });

  it('blocks non-present (dream) floor outputs from mutating worldState or customTables', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_dream', boundChatId: 'chat_dream' });
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_bag',
      name: '背包',
      primaryKey: 'item',
      columns: [
        { key: 'item', label: '物品', type: 'string', required: true },
        { key: 'owner', label: '持有者', type: 'string' },
      ],
    });

    // Establish baseline present sceneState at floor 0
    applyObserverDelta(
      ledger,
      0,
      {
        frame: 'present',
        worldUpdates: {
          sceneState: {
            storyTime: '亥时',
            location: '青石客栈二楼',
            presentPeers: ['p_su'],
            atmosphere: '安宁',
          },
        },
      },
      { floorFingerprint: { len: 10, hash: 'f0' } },
    );

    const chat = [
      { name: 'User', is_user: true, mes: '我在客栈睡下了。' },
      { name: 'Narrator', is_user: false, mes: '梦境之中，你手持神器霜刃站在焚毁的皇城之巅。' },
      { name: 'User', is_user: true, mes: '我猛地惊醒。' },
    ];

    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                frame: 'dream',
                observations: [
                  {
                    id: 'obs_dream_1',
                    frame: 'dream',
                    category: 'vision',
                    visibility: 'inner_only',
                    knownBy: ['user'],
                    fact: '主角梦见自己手持神器霜刃站在焚毁的皇城之巅。',
                  },
                ],
                worldUpdates: {
                  sceneState: {
                    location: '焚毁的皇城之巅',
                    atmosphere: '末日烈焰',
                  },
                  locations: [{ id: 'loc_ruined_palace', name: '焚毁皇城', status: '毁灭' }],
                  items: [{ id: 'itm_frostblade', name: '神器霜刃', owner: 'user' }],
                },
                customTableOps: [
                  { tableId: 'tbl_bag', op: 'upsert', row: { item: '神器霜刃', owner: 'user' } },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    };

    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      apiConfig,
    });

    assert.deepEqual(res.processedFloors, [1]);
    assert.equal(ledger.observations.some(o => o.id === 'obs_dream_1' && o.frame === 'dream'), true);
    assert.equal(ledger.worldState.sceneState.location, '青石客栈二楼');
    assert.equal(ledger.worldState.sceneState.atmosphere, '安宁');
    assert.equal(ledger.worldState.locations.length, 0);
    assert.equal(ledger.worldState.items.length, 0);
    assert.equal(ledger.customTables.tbl_bag.rows.length, 0);
  });

  it('isolates safety refusal and empty LLM outputs as skipped_by_safety without polluting ledger', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_safety', boundChatId: 'chat_safe' });
    const chat = [
      { name: 'User', is_user: true, mes: '黑衣刺客冲进了院子。' },
      { name: 'Narrator', is_user: false, mes: '刀光闪烁，双方在雨夜展开激烈搏杀。' },
      { name: 'Narrator', is_user: false, mes: '另一段被模型空输出拦截的剧情。' },
      { name: 'User', is_user: true, mes: '继续。' },
    ];

    let callIdx = 0;
    const apiConfig = {
      maxRetries: 0,
      customTransport: async (req) => {
        assert.equal(req.returnRawChoice, true);
        callIdx++;
        if (callIdx === 1) {
          return {
            choices: [
              {
                message: { content: "I'm sorry, I cannot assist with this request." },
                finish_reason: 'stop',
              },
            ],
          };
        }
        return {
          choices: [
            {
              message: { content: '   ' },
              finish_reason: 'content_filter',
            },
          ],
        };
      },
    };

    const res1 = await runObserverBatch({ ledger, chat, floors: [1], apiConfig });
    assert.deepEqual(res1.processedFloors, []);
    assert.deepEqual(res1.skippedBySafety, [1]);
    assert.deepEqual(res1.errors, []);
    assert.equal(ledger.floorIndex[1]?.status, 'skipped_by_safety');
    assert.equal(ledger.observations.length, 0);
    assert.equal(Object.keys(ledger.peers).length, 0);

    const res2 = await runObserverBatch({ ledger, chat, floors: [2], apiConfig });
    assert.deepEqual(res2.processedFloors, []);
    assert.deepEqual(res2.skippedBySafety, [2]);
    assert.deepEqual(res2.errors, []);
    assert.equal(ledger.floorIndex[2]?.status, 'skipped_by_safety');
    assert.equal(ledger.observations.length, 0);
  });

  it('supports multi-floor batching (3-5 floors) in a single Observer call', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_batch', boundChatId: 'chat_batch' });
    const chat = [
      { name: 'User', is_user: true, mes: '第0层：步入茶馆。' },
      { name: '掌柜', is_user: false, mes: '第1层：掌柜端上一壶碧螺春。' },
      { name: 'User', is_user: true, mes: '第2层：打听城西古塔的消息。' },
      { name: '掌柜', is_user: false, mes: '第3层：掌柜压低声音说古塔三日前封山了。' },
      { name: 'User', is_user: true, mes: '第4层：谢过掌柜。' },
    ];

    let llmCalls = 0;
    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => {
        llmCalls++;
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  floors: [
                    {
                      floor: 0,
                      frame: 'present',
                      observations: [{ id: 'obs_b0', fact: '主角步入茶馆', knownBy: ['user'] }],
                    },
                    {
                      floor: 1,
                      frame: 'present',
                      peerSignals: [{ id: 'p_boss', name: '掌柜', tier: 'transient' }],
                      observations: [{ id: 'obs_b1', fact: '掌柜奉茶', knownBy: ['user', 'p_boss'] }],
                    },
                    {
                      floor: 2,
                      frame: 'present',
                      observations: [{ id: 'obs_b2', fact: '主角打听古塔', knownBy: ['user', 'p_boss'] }],
                    },
                    {
                      floor: 3,
                      frame: 'present',
                      observations: [
                        {
                          id: 'obs_b3',
                          fact: '掌柜告知古塔三日前封山',
                          knownBy: ['user', 'p_boss'],
                          quotes: [{ speaker: 'p_boss', text: '古塔三日前封山了' }],
                        },
                      ],
                    },
                  ],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        };
      },
    };

    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [0, 1, 2, 3],
      apiConfig,
      isBackfill: true,
    });

    assert.equal(llmCalls, 1);
    assert.deepEqual(res.processedFloors, [0, 1, 2, 3]);
    assert.equal(ledger.observations.length, 4);
    assert.equal(ledger.observations.find(o => o.id === 'obs_b3').verifiedQuotes[0].verified, true);
    assert.equal(ledger.floorIndex[3].status, 'archived');
  });

  it('normalizes summary/content fallback for fact, drops empty observations, and deduplicates identical floor observations', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_norm_obs', boundChatId: 'chat_norm' });
    const chat = [
      { name: '白景昭', is_user: true, mes: '“娘，挣钱的事，我来想办法，您只管等着就好。”我安抚完娘之后了解家里情况。' },
      { name: 'AI', is_user: false, mes: '占位最新楼' },
    ];

    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              frame: 'present',
              observations: [
                { id: 'obs_0_a', fact: '', quoteRefs: ['M0.S1'], knownBy: ['user', 'p_su'] },
                { id: 'obs_0_b', fact: '', quoteRefs: ['M0.S1'], knownBy: ['user'] },
                { id: 'obs_0_c', summary: '白景昭安抚母亲并表示会想办法挣钱解决家用。', knownBy: ['user', 'p_su'] },
                { id: 'obs_0_empty', fact: '', knownBy: ['user'] },
              ],
            }),
          },
          finish_reason: 'stop',
        }],
      }),
    };

    const res = await runObserverBatch({ ledger, chat, floors: [0], apiConfig });
    assert.deepEqual(res.processedFloors, [0]);
    assert.equal(ledger.observations.length, 2);
    assert.ok(ledger.observations.every(o => typeof o.fact === 'string' && o.fact.trim().length > 0));
    assert.ok(ledger.observations.some(o => o.fact.includes('白景昭安抚母亲')));
  });

  it('parses streamed OpenAI SSE chunks cleanly when stream: true is enabled', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_sse', boundChatId: 'chat_sse' });
    const chat = [
      { name: 'User', is_user: true, mes: '我在西市买了一袋生石灰。' },
      { name: 'AI', is_user: false, mes: '占位最新楼' },
    ];

    let capturedBody = null;
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"{\\"frame\\":\\"present\\","},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\"observations\\":[{\\"id\\":\\"obs_sse_1\\",\\"fact\\":\\"主角在西市买了生石灰\\",\\"knownBy\\":[\\"user\\"]}]}" },"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const apiConfig = {
      channel: 'direct',
      baseUrl: 'https://mock-gcli.local/v1',
      apiKey: 'sk-sse',
      model: '抗截断-pg-gemini-4-argon',
      stream: true,
      maxRetries: 0,
      fetchImpl: async (_url, opts) => {
        capturedBody = JSON.parse(opts.body);
        const enc = new TextEncoder().encode(ssePayload);
        let sent = false;
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
          body: {
            getReader() {
              return {
                async read() {
                  if (sent) return { done: true, value: undefined };
                  sent = true;
                  return { done: false, value: enc };
                },
              };
            },
          },
        };
      },
    };

    const res = await runObserverBatch({ ledger, chat, floors: [0], apiConfig });
    assert.equal(capturedBody.stream, true, '抗截断-* model must automatically request stream: true');
    assert.deepEqual(res.processedFloors, [0]);
    assert.equal(ledger.observations.length, 1);
    assert.equal(ledger.observations[0].fact, '主角在西市买了生石灰');
  });
});

describe('Optional decisionRouter.auditWriteDraft (Pre-flight Ruling 3)', () => {
  it('applies frame override (flashback) and knownByOverrides when decisionRouter is enabled', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_router', boundChatId: 'chat_r' });
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_clues',
      name: '线索',
      primaryKey: 'id',
      columns: [{ key: 'id', label: 'ID', type: 'string', required: true }],
    });
    const chat = [
      { name: '苏清寒', is_user: false, mes: '三年前那个雨夜，她独自一人去过祭坛。' },
      { name: 'User', is_user: true, mes: '原来如此。' },
    ];

    let auditArgs = null;
    const decisionRouter = {
      isEnabled: () => true,
      auditWriteDraft: async (args) => {
        auditArgs = args;
        return {
          ok: true,
          frame: 'flashback',
          knownByOverrides: { obs_past: ['user'] },
        };
      },
    };

    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                frame: 'present',
                observations: [
                  {
                    id: 'obs_past',
                    frame: 'present',
                    fact: '三年前雨夜独闯祭坛。',
                    knownBy: ['user', 'p_su', 'p_outsider'],
                  },
                ],
                worldUpdates: {
                  sceneState: { location: '三年前的祭坛' },
                },
                customTableOps: [
                  { tableId: 'tbl_clues', op: 'upsert', row: { id: 'clue_past' } },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    };

    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig,
      decisionRouter,
    });

    assert.ok(auditArgs, 'decisionRouter.auditWriteDraft should be invoked');
    assert.equal(auditArgs.floorText.includes('三年前那个雨夜'), true);
    assert.deepEqual(res.processedFloors, [0]);

    const obs = ledger.observations.find(o => o.id === 'obs_past');
    assert.equal(obs.frame, 'flashback');
    assert.deepEqual(obs.knownBy, ['user']);
    // Flashback override MUST block worldState & customTable mutations
    assert.equal(ledger.worldState.sceneState.location, '');
    assert.equal(ledger.customTables.tbl_clues.rows.length, 0);
  });

  it('rejects draft safely when decisionRouter returns ok:false, and proceeds cleanly when fallback:true', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_router_fb', boundChatId: 'chat_rfb' });
    const chat = [
      { name: 'User', is_user: true, mes: '第一层事件。' },
      { name: 'User', is_user: true, mes: '第二层事件。' },
      { name: 'User', is_user: true, mes: '尾楼。' },
    ];

    const apiConfig = {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                frame: 'present',
                observations: [{ id: 'obs_r', fact: '测试事件', knownBy: ['user'] }],
                worldUpdates: { sceneState: { location: '北门' } },
              }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    };

    const rejectRouter = {
      isEnabled: () => true,
      auditWriteDraft: async () => ({ ok: false, rejectReason: 'violates_canon' }),
    };

    const rejected = await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig,
      decisionRouter: rejectRouter,
    });
    assert.deepEqual(rejected.processedFloors, []);
    assert.equal(rejected.errors.length, 1);
    assert.equal(rejected.errors[0].floor, 0);
    assert.equal(rejected.errors[0].message, 'violates_canon');
    assert.equal(ledger.observations.length, 0);

    const fallbackRouter = {
      isEnabled: () => true,
      auditWriteDraft: async () => ({ ok: false, fallback: true, frame: 'dream' }),
    };

    const allowed = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      apiConfig,
      decisionRouter: fallbackRouter,
    });
    assert.deepEqual(allowed.processedFloors, [1]);
    assert.equal(ledger.observations.length, 1);
    assert.equal(ledger.observations[0].frame, 'present');
    assert.equal(ledger.worldState.sceneState.location, '北门');
  });
});

describe('Dialectic Reflector — Per-Peer Isolation, Restrained no_new_anomaly & Epoch Compaction (Review Focus #3b)', () => {
  it('strictly isolates input per peer via buildPerPeerVisibleInput and never leaks inner_only or other-peer secrets into Reflector prompt', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_iso', boundChatId: 'chat_iso' });

    applyObserverDelta(
      ledger,
      1,
      {
        peerSignals: [
          { id: 'p_su', name: '苏清寒', tier: 'core', summary: '冷面剑客' },
          { id: 'p_lin', name: '林晚', tier: 'recurring', summary: '暗桩情报员' },
        ],
        observations: [
          {
            id: 'obs_shared',
            frame: 'present',
            category: 'interaction',
            visibility: 'spoken',
            knownBy: ['user', 'p_su'],
            fact: '苏清寒在客栈与主角平静饮茶。',
          },
          {
            id: 'obs_user_inner',
            frame: 'present',
            category: 'thought',
            visibility: 'inner_only',
            knownBy: ['user'],
            fact: 'SECRET_USER_INNER_PLOT_XYZ：主角暗中计划偷走玉玺。',
          },
          {
            id: 'obs_polluted_inner',
            frame: 'present',
            category: 'thought',
            visibility: 'inner_only',
            knownBy: ['user', 'p_su'],
            fact: 'SECRET_POLLUTED_INNER_LEAK：不应泄露给苏清寒的多人inner_only独白。',
          },
          {
            id: 'obs_lin_secret',
            frame: 'present',
            category: 'secret',
            visibility: 'private_to_subset',
            knownBy: ['user', 'p_lin'],
            fact: 'SECRET_LIN_ONLY_ABC：林晚秘密递交了暗杀名单。',
          },
        ],
        relations: [
          {
            fromId: 'p_su',
            toId: 'user',
            label: '同行者',
            surfaceAttitude: '平淡',
            innerAttitude: '戒备中带有一丝信任',
            openKnots: [],
          },
          {
            fromId: 'p_lin',
            toId: 'p_su',
            label: '监视对象',
            surfaceAttitude: '客气',
            innerAttitude: 'SECRET_LIN_MIND_DO_NOT_LEAK',
            secretsWithheld: ['SECRET_LIN_WITHHELD'],
          },
        ],
        threads: [
          {
            id: 'th_su_visible',
            type: 'promise',
            title: '明晨同赴城门',
            involvedPeers: ['p_su', 'user'],
            knownBy: ['user', 'p_su'],
          },
          {
            id: 'th_user_secret',
            type: 'plot_mystery',
            title: 'SECRET_THREAD_STEAL_SEAL',
            involvedPeers: ['p_su', 'user'],
            knownBy: ['user'],
          },
        ],
      },
      { floorFingerprint: { len: 10, hash: 'h1' } },
    );

    const suView = buildPerPeerVisibleInput(ledger, 'p_su');
    assert.equal(suView.peer.id, 'p_su');
    assert.deepEqual(
      suView.visibleObservations.map(o => o.id),
      ['obs_shared'],
    );
    assert.deepEqual(
      suView.visibleThreads.map(t => t.id),
      ['th_su_visible'],
    );
    assert.equal(suView.relations.length, 1);
    assert.equal(suView.relations[0].fromId, 'p_su');

    // Run reflector and inspect exact prompt sent for p_su
    const promptsByPeer = {};
    const apiConfig = {
      maxRetries: 0,
      customTransport: async (req) => {
        assert.equal(req.returnRawChoice, true);
        const parsedUser = JSON.parse(req.userPrompt);
        const pid = parsedUser.peer?.id;
        promptsByPeer[pid] = { systemPrompt: req.systemPrompt, userPrompt: req.userPrompt };
        if (pid === 'p_su') {
          return {
            choices: [
              {
                message: { content: JSON.stringify({ peerId: 'p_su', status: 'no_new_anomaly' }) },
                finish_reason: 'stop',
              },
            ],
          };
        }
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  peerId: pid,
                  status: 'updated',
                  currentMindset: '警惕事态发展',
                  relationUpdates: [
                    { fromId: pid, toId: 'user', surfaceAttitude: '谨慎合作' },
                  ],
                  aliasProposals: [
                    { fromId: 'p_shadow', toId: 'p_lin', reason: '同一情报暗号' },
                  ],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        };
      },
    };

    const res = await runDialecticReflector({
      ledger,
      currentFloor: 5,
      apiConfig,
      staticBudgetTokens: 18000,
    });

    assert.equal(res.ran, true);
    assert.ok(res.noNewAnomalyPeers.includes('p_su'));
    assert.equal(res.updatedRelations, 1);
    assert.deepEqual(res.aliasProposals, [
      { fromId: 'p_shadow', toId: 'p_lin', reason: '同一情报暗号' },
    ]);

    // Verify ZERO secret leakage in p_su's prompt
    const suPrompt = promptsByPeer.p_su;
    assert.ok(suPrompt, 'Reflector must invoke LLM for p_su');
    assert.equal(suPrompt.userPrompt.includes('SECRET_USER_INNER_PLOT_XYZ'), false);
    assert.equal(suPrompt.userPrompt.includes('SECRET_POLLUTED_INNER_LEAK'), false);
    assert.equal(suPrompt.userPrompt.includes('SECRET_LIN_ONLY_ABC'), false);
    assert.equal(suPrompt.userPrompt.includes('SECRET_LIN_MIND_DO_NOT_LEAK'), false);
    assert.equal(suPrompt.userPrompt.includes('SECRET_LIN_WITHHELD'), false);
    assert.equal(suPrompt.userPrompt.includes('SECRET_THREAD_STEAL_SEAL'), false);

    // Verify restrained prompt + anti-purple-prose directives
    assert.ok(suPrompt.systemPrompt.includes('no_new_anomaly'));
    assert.match(suPrompt.systemPrompt, /华丽|文学腔|purple prose|melodram/i);

    // Verify p_su received NO synthetic knots
    const suRel = ledger.relations.find(r => r.fromId === 'p_su' && r.toId === 'user');
    assert.equal(suRel.openKnots.length, 0);
  });

  it('triggers Epoch compaction when active observation tokens exceed threshold, marking folded observations archived:true without deleting them', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_epoch', boundChatId: 'chat_ep' });

    // Seed 6 active observations with enough CJK text to exceed Math.floor(200 * 0.55) = 110 tokens
    for (let f = 1; f <= 6; f++) {
      applyObserverDelta(
        ledger,
        f,
        {
          peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
          observations: [
            {
              id: `obs_e_${f}`,
              frame: 'present',
              category: 'event',
              visibility: 'spoken',
              knownBy: ['user', 'p_su'],
              fact: `第${f}层发生的重要江湖事件：苏清寒与主角在青石镇查探失踪商队的线索并记录了目击证词与货单编号。`,
            },
          ],
        },
        { floorFingerprint: { len: 20, hash: `he${f}` } },
      );
    }

    const totalBefore = ledger.observations.length;
    assert.equal(totalBefore, 6);

    const apiConfig = {
      maxRetries: 0,
      customTransport: async (req) => {
        if (req.role === 'epoch_compactor') {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: '青石镇商队失踪初查',
                    summary: '主角与苏清寒在青石镇追查失踪商队线索，收集了早期证词与货单。',
                    keyTurns: ['确认商队在城西失联'],
                    consequences: ['引发后续暗桩追查'],
                    representativeQuoteIds: ['obs_e_1'],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        }
        return {
          choices: [
            {
              message: { content: JSON.stringify({ peerId: 'p_su', status: 'no_new_anomaly' }) },
              finish_reason: 'stop',
            },
          ],
        };
      },
    };

    const res = await runDialecticReflector({
      ledger,
      currentFloor: 6,
      apiConfig,
      staticBudgetTokens: 200, // epochTriggerTokens = floor(200 * 0.55) = 110
    });

    assert.equal(res.ran, true);
    assert.ok(typeof res.createdEpochId === 'string' && res.createdEpochId.length > 0);
    assert.equal(ledger.epochs.length, 1);

    const epoch = ledger.epochs[0];
    assert.equal(epoch.id, res.createdEpochId);
    assert.equal(epoch.title, '青石镇商队失踪初查');
    assert.ok(Array.isArray(epoch.foldedObservationIds) && epoch.foldedObservationIds.length >= 2);

    // Observations MUST NEVER be deleted — only marked archived: true
    assert.equal(ledger.observations.length, totalBefore);
    for (const foldedId of epoch.foldedObservationIds) {
      const obs = ledger.observations.find(o => o.id === foldedId);
      assert.ok(obs);
      assert.equal(obs.archived, true);
      assert.equal(obs.epochId, res.createdEpochId);
    }

    // Newest observation remains active (unarchived)
    const newest = ledger.observations.find(o => o.id === 'obs_e_6');
    assert.equal(newest.archived, false);
  });
});

describe('Stale expectedSessionToken protection', () => {
  it('skips committing cleanly in Observer and Reflector when expectedSessionToken is stale (pre-call and mid-flight)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_stale', boundChatId: 'chat_s' });
    applyObserverDelta(
      ledger,
      0,
      {
        peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
        observations: [{ id: 'obs_init', frame: 'present', fact: '初始事件', knownBy: ['user', 'p_su'] }],
      },
      { floorFingerprint: { len: 5, hash: 'h0' } },
    );

    const chat = [
      { name: 'User', is_user: true, mes: '初始。' },
      { name: '苏清寒', is_user: false, mes: '新楼层对话。' },
      { name: 'User', is_user: true, mes: '尾楼。' },
    ];

    let calledPre = 0;
    const preStaleObs = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      expectedSessionToken: 'sess_wrong_token',
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          calledPre++;
          return { choices: [{ message: { content: '{}' } }] };
        },
      },
    });
    assert.equal(calledPre, 0);
    assert.deepEqual(preStaleObs.processedFloors, []);
    assert.deepEqual(preStaleObs.errors, []);
    assert.equal(ledger.observations.length, 1);

    // Mid-flight token change during Observer LLM call
    const originalToken = ledger.sessionToken;
    const midFlightObs = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      expectedSessionToken: originalToken,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          ledger.sessionToken = 'sess_switched_mid_flight';
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    frame: 'present',
                    observations: [{ id: 'obs_should_not_commit', fact: '不应写入', knownBy: ['user'] }],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });
    assert.deepEqual(midFlightObs.processedFloors, []);
    assert.deepEqual(midFlightObs.errors, []);
    assert.equal(ledger.observations.some(o => o.id === 'obs_should_not_commit'), false);

    // Pre-call stale token for Reflector
    let reflectCalls = 0;
    const preStaleRef = await runDialecticReflector({
      ledger,
      currentFloor: 3,
      expectedSessionToken: 'sess_outdated',
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          reflectCalls++;
          return { choices: [{ message: { content: '{}' } }] };
        },
      },
    });
    assert.equal(reflectCalls, 0);
    assert.equal(preStaleRef.ran, false);

    // Mid-flight token change during Reflector LLM call
    const curToken = ledger.sessionToken;
    const midFlightRef = await runDialecticReflector({
      ledger,
      currentFloor: 3,
      expectedSessionToken: curToken,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          ledger.sessionToken = 'sess_switched_during_reflect';
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    peerId: 'p_su',
                    status: 'updated',
                    currentMindset: '不应写入的新心态',
                    relationUpdates: [{ fromId: 'p_su', toId: 'user', surfaceAttitude: '不应写入' }],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });
    assert.equal(midFlightRef.ran, false);
    assert.equal(ledger.peers.p_su.currentMindset, '');
    assert.equal(ledger.relations.length, 0);
  });
});
