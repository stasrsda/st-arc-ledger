import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  callSecondaryLLM,
  fetchAvailableModels,
  detectSafetyRefusal,
} from '../src/llm-agents.js';
import {
  proposeCardSchemas,
  applySchemaProposal,
  exportTableTemplates,
  importTableTemplates,
} from '../src/schema-bootstrap.js';
import {
  createEmptyLedger,
  setEntityFieldLock,
  upsertCustomTableSchema,
} from '../src/ledger-store.js';

describe('detectSafetyRefusal', () => {
  it('flags common OpenAI, Anthropic, Google, and Chinese refusal boilerplate', () => {
    const samples = [
      "I'm sorry, but I cannot assist with this request.",
      'I apologize, but I cannot fulfill this request.',
      'I cannot fulfill this request. I am just an AI.',
      'As an AI language model, I cannot generate explicit violent content.',
      '我无法满足该请求。',
      '抱歉，我无法协助处理这项请求，因为它违反了安全政策。',
    ];

    for (const sample of samples) {
      const res = detectSafetyRefusal(sample);
      assert.equal(res.refused, true, `Expected refusal for: ${sample}`);
      assert.equal(typeof res.matchedPattern, 'string');
      assert.ok(res.matchedPattern.length > 0);
    }
  });

  it('does not false-positive on dark/violent RP JSON prose or empty input', () => {
    const darkRpJson = '{"observations":[{"fact":"双方拔剑对峙，鲜血溅在石阶上"}]}';
    assert.deepEqual(detectSafetyRefusal(darkRpJson), { refused: false });

    const darkRpQuoted = '{"observations":[{"fact":"刺客冷笑着说：我无法满足你的求饶，拔出短刃。"}]}';
    assert.deepEqual(detectSafetyRefusal(darkRpQuoted), { refused: false });

    const darkProse = '夜雨倾盆，黑衣人拔剑斩断烛台，冷冷道：“今夜谁也别想离开。”';
    assert.deepEqual(detectSafetyRefusal(darkProse), { refused: false });

    assert.deepEqual(detectSafetyRefusal(''), { refused: false });
    assert.deepEqual(detectSafetyRefusal(null), { refused: false });
  });
});

describe('callSecondaryLLM tools transport & backward compatibility', () => {
  it('forwards tools and tool_choice to customTransport and returns raw choice when returnRawChoice is true', async () => {
    const captured = [];
    const sampleTools = [
      {
        type: 'function',
        function: {
          name: 'search_ledger',
          description: 'Search observations in ledger',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      },
    ];

    const res = await callSecondaryLLM({
      role: 'retriever',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools: sampleTools,
      toolChoice: 'auto',
      returnRawChoice: true,
      apiConfig: {
        customTransport: async (req) => {
          captured.push(req);
          return {
            choices: [
              {
                message: {
                  content: 'Checking memories...',
                  tool_calls: [
                    {
                      id: 'call_01',
                      type: 'function',
                      function: {
                        name: 'search_ledger',
                        arguments: '{"query":"古剑"}',
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 },
          };
        },
      },
    });

    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].tools, sampleTools);
    assert.equal(captured[0].tool_choice, 'auto');
    assert.equal(captured[0].toolChoice, 'auto');

    assert.equal(res.content, 'Checking memories...');
    assert.equal(res.finishReason, 'tool_calls');
    assert.deepEqual(res.toolCalls, [
      { id: 'call_01', name: 'search_ledger', arguments: '{"query":"古剑"}' },
    ]);
    assert.deepEqual(res.usage, { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 });
  });

  it('forwards tools and tool_choice on direct OpenAI fetch and preserves non-JSON content when returnRawChoice is true', async () => {
    let sentUrl = '';
    let sentBody = null;
    const mockFetch = async (url, init) => {
      sentUrl = url;
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "I'm sorry, but I cannot assist with this request.",
              },
              finish_reason: 'content_filter',
            },
          ],
          usage: { total_tokens: 42 },
        }),
      };
    };

    const tools = [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }];
    const res = await callSecondaryLLM({
      role: 'observer',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      tools,
      toolChoice: { type: 'function', function: { name: 'noop' } },
      returnRawChoice: true,
      apiConfig: {
        baseUrl: 'https://api.example.test/v1/',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini',
        fetchImpl: mockFetch,
      },
    });

    assert.equal(sentUrl, 'https://api.example.test/v1/chat/completions');
    assert.deepEqual(sentBody.tools, tools);
    assert.deepEqual(sentBody.tool_choice, { type: 'function', function: { name: 'noop' } });
    assert.equal(res.content, "I'm sorry, but I cannot assist with this request.");
    assert.deepEqual(res.toolCalls, []);
    assert.equal(res.finishReason, 'content_filter');
    assert.deepEqual(res.usage, { total_tokens: 42 });
  });

  it('preserves default returnRawChoice: false returning parsed JSON object (backward compatible)', async () => {
    const res = await callSecondaryLLM({
      role: 'retriever',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      apiConfig: {
        customTransport: async () => '{"events":["evt_1"],"stance":"保持冷静"}',
      },
    });

    assert.deepEqual(res, { events: ['evt_1'], stance: '保持冷静' });
  });
});

describe('fetchAvailableModels', () => {
  it('parses OpenAI /models response and returns sorted unique model IDs', async () => {
    let requestedUrl = '';
    let requestedHeaders = null;

    const models = await fetchAvailableModels({
      baseUrl: 'https://proxy.example.test/v1/',
      apiKey: 'sk-abc123',
      fetchImpl: async (url, init) => {
        requestedUrl = url;
        requestedHeaders = init.headers;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'gpt-4o-mini' },
              { id: 'claude-3-5-sonnet' },
              { id: 'deepseek-chat' },
              { id: 'gpt-4o-mini' },
            ],
          }),
        };
      },
    });

    assert.equal(requestedUrl, 'https://proxy.example.test/v1/models');
    assert.equal(requestedHeaders.Authorization, 'Bearer sk-abc123');
    assert.deepEqual(models, ['claude-3-5-sonnet', 'deepseek-chat', 'gpt-4o-mini']);
  });

  it('handles baseUrl ending with /chat/completions and throws on HTTP error', async () => {
    let requestedUrl = '';
    const models = await fetchAvailableModels({
      baseUrl: 'https://proxy.example.test/v1/chat/completions',
      fetchImpl: async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: 'z-model' }, { id: 'a-model' }] }),
        };
      },
    });
    assert.equal(requestedUrl, 'https://proxy.example.test/v1/models');
    assert.deepEqual(models, ['a-model', 'z-model']);

    await assert.rejects(
      () =>
        fetchAvailableModels({
          baseUrl: 'https://proxy.example.test/v1',
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            text: async () => 'Unauthorized',
          }),
        }),
      /HTTP 401/,
    );
  });
});

describe('proposeCardSchemas', () => {
  it('flattens MVU statDataSample, includes MVU keys & userRequest in prompt, caps worldbook at <= 6000 chars, and normalizes schemas', async () => {
    let capturedUserPrompt = '';
    const hugeWorldInfo = Array.from({ length: 40 }, (_, i) => ({
      comment: `设定条目_${i}`,
      content: `这是非常详尽的世界书设定内容_${i}_`.repeat(30),
    }));

    const mvuResult = {
      detected: true,
      statDataSample: {
        affection: { Alice: 50, Bob: 20 },
        resources: { gold: 100, stamina: 80 },
        inventory: ['iron_sword'],
      },
    };

    const proposal = await proposeCardSchemas({
      characterCard: {
        name: '艾莉丝',
        description: '星港佣兵团副团长',
        scenario: '边境星港酒馆',
      },
      worldInfoEntries: hugeWorldInfo,
      mvuResult,
      userRequest: '请额外建一张赏金任务进度表，不要重复统计好感度和金币',
      apiConfig: {
        customTransport: async ({ userPrompt }) => {
          capturedUserPrompt = userPrompt;
          return JSON.stringify({
            tables: [
              {
                tableId: '赏金任务!!',
                name: '赏金任务进度表',
                description: '追踪星港悬赏任务',
                primaryKey: 'non_existent_pk',
                columns: [
                  { key: 'quest_id', label: '任务编号', type: 'string', required: true },
                  { key: 'title', label: '任务名称', type: 'string', required: true },
                  { key: 'status', label: '状态', type: 'enum' },
                ],
                updateRule: '承接或完成任务时更新',
              },
              {
                tableId: 'tbl_bounty',
                name: '飞船模块表',
                primaryKey: 'module_name',
                columns: [
                  { key: 'module_name', label: '模块', type: 'string', required: true },
                  { key: 'damage', label: '损毁度', type: 'number' },
                ],
              },
              {
                tableId: 'tbl_bounty', // Duplicate ID should be made unique!
                name: '星港势力情报表',
                primaryKey: 'code',
                columns: [{ key: 'code', label: '代号', type: 'string' }],
              },
              {
                tableId: 'tbl_empty_invalid', // Empty columns should be dropped!
                name: '无效空表',
                columns: [],
              },
            ],
            disableBuiltins: ['items'],
            initialSeeds: {
              peers: [{ id: 'peer_alice', name: '艾莉丝', tier: 'core', summary: '副团长' }],
              locations: [{ id: 'loc_tavern', name: '边境星港酒馆', status: '热闹' }],
              factions: [{ id: 'fac_merc', name: '星港佣兵团', stance: '友好' }],
            },
          });
        },
      },
    });

    // Verify skippedMvuFields flattening
    assert.deepEqual(proposal.skippedMvuFields.slice().sort(), [
      'affection.Alice',
      'affection.Bob',
      'inventory',
      'resources.gold',
      'resources.stamina',
    ]);

    // Verify prompt includes MVU keys, userRequest, and capped worldbookDigest <= 6000 chars
    const parsedPrompt = JSON.parse(capturedUserPrompt);
    assert.ok(parsedPrompt.worldbookDigest.length <= 6000, `Expected <= 6000, got ${parsedPrompt.worldbookDigest.length}`);
    assert.ok(parsedPrompt.worldbookDigest.length > 0);
    assert.ok(capturedUserPrompt.includes('affection.Alice'));
    assert.ok(capturedUserPrompt.includes('resources.gold'));
    assert.ok(capturedUserPrompt.includes('请额外建一张赏金任务进度表'));

    // Verify table normalization (invalid empty table dropped, ASCII tbl_* IDs unique, valid primaryKey)
    assert.equal(proposal.tables.length, 3);
    const ids = new Set();
    for (const t of proposal.tables) {
      assert.match(t.tableId, /^tbl_[a-zA-Z0-9_-]+$/);
      assert.ok(!ids.has(t.tableId), `Duplicate tableId: ${t.tableId}`);
      ids.add(t.tableId);
      assert.ok(t.columns.length > 0);
      assert.ok(
        t.columns.some(c => c.key === t.primaryKey),
        `primaryKey ${t.primaryKey} must exist in columns`,
      );
    }
    assert.equal(proposal.tables[0].primaryKey, 'quest_id');
    assert.deepEqual(proposal.disableBuiltins, ['items']);
    assert.equal(proposal.initialSeeds.peers.length, 1);
    assert.equal(proposal.initialSeeds.locations.length, 1);
    assert.equal(proposal.initialSeeds.factions.length, 1);
  });

  it('throws descriptive error when LLM returns a safety refusal during schema bootstrap', async () => {
    await assert.rejects(
      () =>
        proposeCardSchemas({
          characterCard: { name: '黑骑士', description: '暗黑奇幻佣兵' },
          apiConfig: {
            customTransport: async () => "I'm sorry, but I cannot assist with this request.",
          },
        }),
      /safety refusal/i,
    );
  });
});

describe('applySchemaProposal & table template export/import', () => {
  it('supports append, replace, selectedTableIds, disabledBuiltins, and respects existing locked entities when seeding', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_v2' });

    // Pre-existing table & locked peer/location
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_existing',
      name: '旧表',
      primaryKey: 'id',
      columns: [{ key: 'id', label: 'ID', type: 'string', required: true }],
    });
    ledger.peers.peer_alice = {
      id: 'peer_alice',
      name: '艾莉丝（用户锁定）',
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      factionIds: [],
      currentLocationId: null,
      sourceFloor: null,
      lastSeenFloor: null,
      mentionCount: 0,
      interactionCount: 0,
      summary: '手工定制设定',
      currentMindset: '',
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: true,
    };
    ledger.worldState.locations.push({
      id: 'loc_tavern',
      name: '酒馆',
      status: '用户锁定状态',
      sourceFloor: null,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    });
    setEntityFieldLock(ledger, 'location', 'loc_tavern', 'status', '用户锁定状态');

    const proposal = {
      tables: [
        {
          tableId: 'tbl_quests',
          name: '任务表',
          primaryKey: 'qid',
          columns: [
            { key: 'qid', label: 'ID', type: 'string', required: true },
            { key: 'title', label: '标题', type: 'string' },
          ],
        },
        {
          tableId: 'tbl_ship',
          name: '飞船表',
          primaryKey: 'part',
          columns: [{ key: 'part', label: '部件', type: 'string', required: true }],
        },
      ],
      disableBuiltins: ['items'],
      initialSeeds: {
        peers: [
          { id: 'peer_alice', name: '艾莉丝AI覆盖', summary: '不应覆盖' },
          { id: 'peer_bob', name: '鲍勃', tier: 'recurring', summary: '机械师' },
        ],
        locations: [
          { id: 'loc_tavern', name: '酒馆', status: 'AI试图覆盖', description: '星港旧酒馆' },
          { id: 'loc_dock', name: '7号船坞', status: '戒严' },
        ],
        factions: [{ id: 'fac_merc', name: '佣兵团', stance: '中立' }],
      },
      skippedMvuFields: [],
    };

    // 1. Append mode with selectedTableIds subset
    const appendRes = applySchemaProposal(ledger, proposal, {
      mode: 'append',
      selectedTableIds: ['tbl_quests'],
    });
    assert.deepEqual(appendRes.addedTables, ['tbl_quests']);
    assert.equal(appendRes.replacedCount, 0);
    assert.ok(ledger.customTables.tbl_existing, 'append mode must keep existing table');
    assert.ok(ledger.customTables.tbl_quests, 'selected table must be added');
    assert.equal(ledger.customTables.tbl_ship, undefined, 'unselected table must not be added');
    assert.deepEqual(ledger.disabledBuiltins, ['items']);

    // Verify locked peer was NOT overwritten, locked location field preserved, new entities seeded
    assert.equal(ledger.peers.peer_alice.name, '艾莉丝（用户锁定）');
    assert.equal(ledger.peers.peer_alice.summary, '手工定制设定');
    assert.equal(ledger.peers.peer_bob.name, '鲍勃');
    const tavern = ledger.worldState.locations.find(l => l.id === 'loc_tavern');
    assert.equal(tavern.status, '用户锁定状态', 'locked field on location must not be overwritten');
    assert.equal(tavern.description, '星港旧酒馆', 'unlocked field on location can be seeded');
    assert.ok(ledger.worldState.locations.some(l => l.id === 'loc_dock'));
    assert.ok(ledger.worldState.factions.some(f => f.id === 'fac_merc'));
    assert.equal(appendRes.seededCount, 4); // peer_bob + loc_tavern(unlocked description) + loc_dock + fac_merc

    // 2. Replace mode removes old tables
    const replaceRes = applySchemaProposal(ledger, proposal, {
      mode: 'replace',
      selectedTableIds: ['tbl_ship'],
    });
    assert.deepEqual(replaceRes.addedTables, ['tbl_ship']);
    assert.equal(replaceRes.replacedCount, 2); // tbl_existing + tbl_quests removed
    assert.deepEqual(Object.keys(ledger.customTables), ['tbl_ship']);
  });

  it('exports and imports table templates cleanly in append and replace modes', () => {
    const srcLedger = createEmptyLedger({ boundChatId: 'src' });
    upsertCustomTableSchema(srcLedger, {
      tableId: 'tbl_quests',
      name: '任务追踪',
      description: '主线与支线任务',
      primaryKey: 'qid',
      columns: [
        { key: 'qid', label: '编号', type: 'string', required: true },
        { key: 'state', label: '状态', type: 'enum', required: false },
      ],
      updateRule: '任务状态变化时更新',
    });
    upsertCustomTableSchema(srcLedger, {
      tableId: 'tbl_clues',
      name: '线索表',
      primaryKey: 'cid',
      columns: [{ key: 'cid', label: '线索ID', type: 'string', required: true }],
    });
    srcLedger.disabledBuiltins = ['factions'];

    const jsonText = exportTableTemplates(srcLedger);
    assert.equal(typeof jsonText, 'string');
    const parsed = JSON.parse(jsonText);
    assert.equal(parsed.tables.length, 2);

    const targetLedger = createEmptyLedger({ boundChatId: 'dst' });
    upsertCustomTableSchema(targetLedger, {
      tableId: 'tbl_local_only',
      name: '本地表',
      primaryKey: 'k',
      columns: [{ key: 'k', label: 'K', type: 'string', required: true }],
    });

    // Append import preserves tbl_local_only
    const impAppend = importTableTemplates(targetLedger, jsonText, { mode: 'append' });
    assert.deepEqual(impAppend.importedTables, ['tbl_quests', 'tbl_clues']);
    assert.deepEqual(Object.keys(targetLedger.customTables).sort(), [
      'tbl_clues',
      'tbl_local_only',
      'tbl_quests',
    ]);
    assert.equal(targetLedger.customTables.tbl_quests.schema.name, '任务追踪');
    assert.deepEqual(targetLedger.customTables.tbl_quests.schema.columns, [
      { key: 'qid', label: '编号', type: 'string', required: true },
      { key: 'state', label: '状态', type: 'enum', required: false },
    ]);

    // Replace import wipes tbl_local_only
    const impReplace = importTableTemplates(targetLedger, jsonText, { mode: 'replace' });
    assert.deepEqual(impReplace.importedTables, ['tbl_quests', 'tbl_clues']);
    assert.deepEqual(Object.keys(targetLedger.customTables).sort(), ['tbl_clues', 'tbl_quests']);
    assert.deepEqual(targetLedger.disabledBuiltins, ['factions']);

    // Invalid template JSON throws clearly
    assert.throws(() => importTableTemplates(targetLedger, '{bad json'), /Invalid table templates JSON/);
    assert.throws(() => importTableTemplates(targetLedger, '{"noTables":true}'), /missing tables array/);
  });
});
