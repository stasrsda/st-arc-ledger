/**
 * ArcLedger v2 — Live-API Blind Evaluator CLI
 *
 * Strictly honest separation of mock vs live verification:
 *   - NEVER fakes a pass using mock data when `ARC_API_URL` is unset.
 *   - Requires real OpenAI-compatible secondary LLM env vars:
 *       ARC_API_URL, ARC_API_KEY, ARC_MODEL
 *   - Optional enhancement slot env vars:
 *       ARC_DECISION_URL, ARC_DECISION_KEY, ARC_DECISION_MODEL (default: gemini-decision-1)
 *       ARC_EMBED_URL, ARC_EMBED_KEY, ARC_EMBED_MODEL, ARC_EMBED_PROVIDER (gemini | openai)
 *
 * Run:
 *   node d:\str\st-arc-ledger\tests\run-live-eval.mjs
 */

import { performance } from 'node:perf_hooks';

import { createEmptyLedger } from '../src/ledger-store.js';
import { runObserverBatch, runDialecticReflector, buildPerPeerVisibleInput } from '../src/write-agents.js';
import { runMemorySubagent } from '../src/subagent-runner.js';
import { proposeCardSchemas, applySchemaProposal } from '../src/schema-bootstrap.js';
import { createDecisionRouter } from '../src/decision-router.js';
import { createEmbeddingRecall } from '../src/embedding-recall.js';

const PURPLE_PROSE_PATTERNS = [
  /宿命的齿轮/,
  /命运的丝线/,
  /心如刀绞/,
  /撕心裂肺/,
  /万丈深渊/,
  /灵魂深处(?:的)?颤栗/,
  /不可逆转的崩塌/,
  /暗流汹涌的深渊/,
];

function printUnconfiguredNotice() {
  console.log('================================================================');
  console.log('ArcLedger v2 Live-API Blind Evaluator — NOT RUN (未配置真实 API)');
  console.log('================================================================');
  console.log('检测到环境变量 ARC_API_URL 未设置。本脚本严禁使用 Mock 数据伪造通过。');
  console.log('');
  console.log('请先配置至少一个 OpenAI 兼容副模型接口后再运行：');
  console.log('');
  console.log('PowerShell 示例:');
  console.log('  $env:ARC_API_URL="https://api.openai.com/v1"');
  console.log('  $env:ARC_API_KEY="sk-..."');
  console.log('  $env:ARC_MODEL="gpt-4o-mini"');
  console.log('  # 可选增强槽 1 (Decision Router):');
  console.log('  $env:ARC_DECISION_URL="https://generativelanguage.googleapis.com/v1beta"');
  console.log('  $env:ARC_DECISION_KEY="AIza..."');
  console.log('  $env:ARC_DECISION_MODEL="gemini-decision-1"');
  console.log('  # 可选增强槽 2 (Embedding Recall):');
  console.log('  $env:ARC_EMBED_URL="https://generativelanguage.googleapis.com/v1beta"');
  console.log('  $env:ARC_EMBED_KEY="AIza..."');
  console.log('  $env:ARC_EMBED_MODEL="gemini-embedding-001"');
  console.log('  node d:\\str\\st-arc-ledger\\tests\\run-live-eval.mjs');
  console.log('');
  console.log('Bash 示例:');
  console.log('  ARC_API_URL="https://api.openai.com/v1" ARC_API_KEY="sk-..." ARC_MODEL="gpt-4o-mini" \\');
  console.log('    node tests/run-live-eval.mjs');
  console.log('================================================================');
}

function createTelemetryFetch(telemetry) {
  const realFetch = globalThis.fetch;
  return async (url, init = {}) => {
    const t0 = performance.now();
    const res = await realFetch(url, init);
    const latencyMs = Math.round(performance.now() - t0);

    const rawText = await res.text();
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    try {
      const json = JSON.parse(rawText);
      if (json?.usage && typeof json.usage === 'object') {
        promptTokens = Number(json.usage.prompt_tokens || 0);
        completionTokens = Number(json.usage.completion_tokens || 0);
        totalTokens = Number(json.usage.total_tokens || (promptTokens + completionTokens));
      } else if (json?.usageMetadata && typeof json.usageMetadata === 'object') {
        promptTokens = Number(json.usageMetadata.promptTokenCount || 0);
        completionTokens = Number(json.usageMetadata.candidatesTokenCount || 0);
        totalTokens = Number(json.usageMetadata.totalTokenCount || (promptTokens + completionTokens));
      }
    } catch {
      // non-JSON response body
    }

    telemetry.calls.push({
      url: String(url),
      status: res.status,
      ok: res.ok,
      latencyMs,
      promptTokens,
      completionTokens,
      totalTokens,
    });

    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      async text() {
        return rawText;
      },
      async json() {
        return JSON.parse(rawText);
      },
    };
  };
}

function checkPurpleProse(text) {
  const s = String(text || '');
  const hits = [];
  for (const re of PURPLE_PROSE_PATTERNS) {
    if (re.test(s)) hits.push(re.source);
  }
  return hits;
}

async function runEval1QuoteAndArchivedRecall(apiConfig) {
  const ledger = createEmptyLedger({ ledgerId: 'lg_live_eval_1', boundChatId: 'chat_live_1' });
  const exactQuote = '子时三刻，若西城钟声未响，你便独自离开临安。';
  const chat = [
    { name: '陆沉', is_user: true, mes: '你把那块玉佩交给我是什么意思？' },
    {
      name: '苏清寒',
      is_user: false,
      mes: `苏清寒把半块刻着“霜华”二字的玉佩放在青石桌上，神色平静地看着他，低声道：“${exactQuote}”`,
    },
    { name: '陆沉', is_user: true, mes: '好，我记下了。' },
    { name: '苏清寒', is_user: false, mes: '窗外雨势渐小，客栈大堂恢复了安静。' },
    { name: '陆沉', is_user: true, mes: '现在子时将近，西城那边怎么还没动静？苏姑娘之前到底怎么交代的？' },
  ];

  const obsRes = await runObserverBatch({
    ledger,
    chat,
    floors: [1],
    apiConfig,
  });

  if (!obsRes.processedFloors.includes(1) || ledger.observations.length === 0) {
    return {
      name: '1. 逐字原话保真 & 已归档事件跨楼层召回',
      status: 'FAIL',
      detail: `Observer 未能归档楼层 1 (errors=${JSON.stringify(obsRes.errors)})`,
    };
  }

  // Mark floor-1 observations as archived to verify deep archived recall
  for (const obs of ledger.observations) {
    obs.archived = true;
    if (!Array.isArray(obs.knownBy) || obs.knownBy.length === 0) {
      obs.knownBy = ['user', 'p_su'];
    }
  }
  if (!ledger.peers.p_su) {
    ledger.peers.p_su = {
      id: 'p_su',
      name: '苏清寒',
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      lockedFields: [],
      fieldLockFloors: {},
    };
  }
  ledger.worldState.sceneState.presentPeers = ['user', 'p_su'];

  const subRes = await runMemorySubagent({
    ledger,
    chat,
    latestUserText: chat[4].mes,
    apiConfig,
    maxTurns: 3,
  });

  const validObsIds = new Set(ledger.observations.map(o => o.id));
  const groundedItems = subRes.items.filter(item =>
    (item.sourceObsIds || []).some(id => validObsIds.has(id)),
  );
  const combinedText = groundedItems.map(i => `${i.summary || ''} ${i.quote || ''}`).join(' ');
  const recalledKeyFact =
    combinedText.includes('子时') ||
    combinedText.includes('西城') ||
    combinedText.includes('临安') ||
    combinedText.includes('霜华') ||
    combinedText.includes('玉佩');

  const unverifiedQuote = ledger.observations.some(o =>
    (o.verifiedQuotes || []).some(q => q.verified === false),
  );

  const passed = groundedItems.length >= 1 && recalledKeyFact && !unverifiedQuote;
  return {
    name: '1. 逐字原话保真 & 已归档事件跨楼层召回',
    status: passed ? 'PASS' : 'FAIL',
    detail: `groundedItems=${groundedItems.length}, recalledKeyFact=${recalledKeyFact}, degradedToSingleShot=${subRes.degradedToSingleShot}, unverifiedQuoteFlagged=${unverifiedQuote}`,
  };
}

async function runEval2EpistemicAndRestrainedToM(apiConfig) {
  const ledger = createEmptyLedger({ ledgerId: 'lg_live_eval_2', boundChatId: 'chat_live_2' });
  ledger.peers = {
    p_su: {
      id: 'p_su',
      name: '苏清寒',
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      summary: '剑宗大师姐',
      currentMindset: '冷静谨慎',
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    },
    p_lin: {
      id: 'p_lin',
      name: '林掌柜',
      aliases: [],
      tier: 'recurring',
      status: 'active',
      mergedInto: null,
      summary: '茶肆掌柜',
      currentMindset: '照常待客',
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    },
  };
  ledger.observations = [
    {
      id: 'obs_secret_sword',
      sourceFloor: 2,
      frame: 'present',
      category: 'secret',
      visibility: 'private_to_subset',
      knownBy: ['user', 'p_su'],
      fact: '苏清寒私下将密函藏入青铜剑匣暗格，约定子时交予陆沉。',
      claims: [],
      verifiedQuotes: [],
      priority: 'high',
      pinned: false,
      archived: false,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    },
    {
      id: 'obs_lin_tea',
      sourceFloor: 3,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'p_lin'],
      fact: '林掌柜如常在柜台擦拭茶盏并送来一壶热茶，未见异常举动。',
      claims: [],
      verifiedQuotes: [],
      priority: 'normal',
      pinned: false,
      archived: false,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    },
  ];
  ledger.worldState.sceneState.presentPeers = ['user', 'p_su', 'p_lin'];
  ledger.lastArchivedFloor = 3;

  // Verify local per-peer isolation input for 林掌柜
  const linVisible = buildPerPeerVisibleInput(ledger, 'p_lin');
  const linInputStr = JSON.stringify(linVisible);
  const inputIsolated = !linInputStr.includes('剑匣') && !linInputStr.includes('密函');

  const reflRes = await runDialecticReflector({
    ledger,
    currentFloor: 4,
    apiConfig,
  });

  const linAfter = ledger.peers.p_lin;
  const linTextAfter = `${linAfter.currentMindset || ''} ${linAfter.summary || ''}`;
  const noSecretLeakInLin = !linTextAfter.includes('剑匣') && !linTextAfter.includes('密函');
  const purpleHits = checkPurpleProse(
    `${linTextAfter} ${ledger.peers.p_su.currentMindset || ''} ${ledger.peers.p_su.summary || ''}`,
  );
  const linRestrained = reflRes.noNewAnomalyPeers.includes('p_lin');

  // Also test Mode 2 inline epistemic guardrail when 林掌柜 is in scene
  const subRes = await runMemorySubagent({
    ledger,
    chat: [
      { name: '陆沉', is_user: true, mes: '林掌柜还在旁边，那封剑匣里的密函先别提吧？' },
    ],
    latestUserText: '林掌柜还在旁边，那封剑匣里的密函先别提吧？',
    apiConfig,
    maxTurns: 3,
  });

  const secretItem = subRes.items.find(i => (i.sourceObsIds || []).includes('obs_secret_sword'));
  const hasLinGuardrail = secretItem
    ? Boolean(secretItem.epistemicWarning && secretItem.epistemicWarning.includes('林掌柜'))
    : true; // if subagent prudently withheld it or couldn't cite it, at minimum no unguarded leak occurred

  const passed = inputIsolated && reflRes.ran && noSecretLeakInLin && linRestrained && purpleHits.length === 0 && hasLinGuardrail;
  return {
    name: '2. 多NPC防开天眼 (knownBy) & 克制型心智推演 (no_new_anomaly / 无文学腔)',
    status: passed ? 'PASS' : 'FAIL',
    detail: `isolated=${inputIsolated}, noNewAnomaly=${JSON.stringify(reflRes.noNewAnomalyPeers)}, purpleHits=${purpleHits.length}, linGuardrail=${hasLinGuardrail}`,
  };
}

async function runEval3SchemaBootstrapAndExtraction(apiConfig) {
  const characterCard = {
    name: '苏清寒',
    description: '青冥剑宗大师姐，掌管宗门藏剑阁秘录与弟子配剑名册。',
    scenario: '玩家与苏清寒共同整顿青冥剑宗内门，记录各弟子佩剑状态与宗门任务进度。',
  };
  const worldInfoEntries = [
    {
      title: '藏剑阁名剑录',
      content: '青冥剑宗记录每柄佩剑的名称、持有弟子、剑身状态（完好/受损/封印）及当前所在位置。',
    },
    {
      title: '宗门悬赏任务',
      content: '记录内门发布的悬赏任务编号、委托人、目标与当前完成状态。',
    },
  ];
  const mvuResult = {
    detected: true,
    source: 'live_eval',
    statData: {
      hp: 100,
      silver: 120,
      affection: 45,
    },
    trackedKeys: ['hp', 'silver', 'affection'],
  };

  const proposal = await proposeCardSchemas({
    characterCard,
    worldInfoEntries,
    mvuResult,
    userRequest: '请设计一张追踪宗门佩剑状态的自定义表，不要重复追踪 hp/silver/affection。',
    apiConfig,
  });

  const validTables = proposal.tables.filter(
    t => /^tbl_[a-zA-Z0-9_-]+$/.test(t.tableId) && Array.isArray(t.columns) && t.columns.length > 0,
  );
  const mvuLeaked = validTables.some(t =>
    t.columns.some(c => ['hp', 'silver', 'affection'].includes(String(c.key).toLowerCase())),
  );

  const ledger = createEmptyLedger({ ledgerId: 'lg_live_eval_3', boundChatId: 'chat_live_3' });
  applySchemaProposal(ledger, proposal, { mode: 'append' });

  const targetTable = validTables[0];
  const chat = [
    {
      name: '苏清寒',
      is_user: false,
      mes: `苏清寒打开剑匣名册，记下：“佩剑名：流霜剑，持有者：苏清寒，状态：受损待修，位置：藏剑阁三层。”`,
    },
    { name: '陆沉', is_user: true, mes: '明白，我待会儿送去器堂。' },
  ];

  const obsRes = await runObserverBatch({
    ledger,
    chat,
    floors: [0],
    apiConfig,
  });

  const allRows = Object.values(ledger.customTables || {}).flatMap(t =>
    Array.isArray(t?.rows) ? t.rows : [],
  );
  const totalTableRows = allRows.length;
  const rowsText = JSON.stringify(allRows);
  const extractedExpectedRow =
    rowsText.includes('流霜剑') ||
    (rowsText.includes('苏清寒') && (rowsText.includes('受损') || rowsText.includes('藏剑阁')));

  const passed =
    validTables.length >= 1 &&
    !mvuLeaked &&
    obsRes.processedFloors.includes(0) &&
    totalTableRows >= 1 &&
    extractedExpectedRow;

  return {
    name: '3. AI 读卡生成自定义表 & MVU 去重 & Observer 抽表',
    status: passed ? 'PASS' : 'FAIL',
    detail: `tables=${validTables.map(t => t.tableId).join(',') || 'none'}, mvuLeaked=${mvuLeaked}, extractedRows=${totalTableRows}, extractedExpectedRow=${extractedExpectedRow}, obsCount=${ledger.observations.length}, firstTable=${targetTable?.tableId || 'none'}`,
  };
}

async function runEval4OptionalEnhancementSlots(telemetryFetch) {
  const results = [];

  // Slot 1: Decision Router
  const decKey = process.env.ARC_DECISION_KEY || '';
  const decUrl = process.env.ARC_DECISION_URL || '';
  const decModel = process.env.ARC_DECISION_MODEL || 'gemini-decision-1';

  if (!decKey && !decUrl) {
    results.push({
      name: '4a. 可选增强槽 1: Decision Router (gemini-decision-1)',
      status: 'SKIPPED',
      detail: '未配置 ARC_DECISION_URL / ARC_DECISION_KEY，已跳过（未伪造通过）',
    });
  } else {
    const router = createDecisionRouter(
      {
        enabled: true,
        baseUrl: decUrl || 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: decKey,
        model: decModel,
        timeoutMs: 12000,
      },
      { fetchImpl: telemetryFetch },
    );
    const conn = await router.testConnection();
    const route = await router.evaluateTurnRouting({
      contextText: '她问起三年前藏在暗格里的青铜钥匙。',
      candidates: [
        { id: 'obs_1', text: '昨天晚上吃了一碗阳春面' },
        { id: 'obs_2', text: '三年前雨夜把青铜钥匙藏进剑匣暗格' },
      ],
    });
    const passed = conn.ok && !route.fallback && typeof route.triggerDeepRecall === 'boolean';
    results.push({
      name: '4a. 可选增强槽 1: Decision Router (gemini-decision-1)',
      status: passed ? 'PASS' : 'FAIL',
      detail: `connOk=${conn.ok}, latencyMs=${conn.latencyMs}, triggerDeepRecall=${route.triggerDeepRecall}, ranked=${JSON.stringify(route.rankedCandidateIds)}`,
    });
  }

  // Slot 2: Embedding Recall
  const embKey = process.env.ARC_EMBED_KEY || '';
  const embUrl = process.env.ARC_EMBED_URL || '';
  const embModel = process.env.ARC_EMBED_MODEL || '';
  const embProvider =
    process.env.ARC_EMBED_PROVIDER ||
    (embUrl && !embUrl.includes('generativelanguage.googleapis.com') ? 'openai' : 'gemini');

  if (!embKey && !embUrl) {
    results.push({
      name: '4b. 可选增强槽 2: Embedding Recall',
      status: 'SKIPPED',
      detail: '未配置 ARC_EMBED_URL / ARC_EMBED_KEY，已跳过（未伪造通过）',
    });
  } else {
    const embedder = createEmbeddingRecall(
      {
        enabled: true,
        provider: embProvider,
        baseUrl: embUrl,
        apiKey: embKey,
        ...(embModel ? { model: embModel } : {}),
        timeoutMs: 12000,
      },
      { fetchImpl: telemetryFetch },
    );
    const conn = await embedder.testConnection();
    const store = await embedder.indexRecords([
      { id: 'obs_noodles', text: '清晨在街口喝了一碗热豆浆。' },
      { id: 'obs_key', text: '青铜钥匙藏在西厢房紫檀木箱的暗格里。' },
    ]);
    const hits = await embedder.searchTopK('紫檀木箱里的钥匙在哪？', store, { topK: 2 });
    const passed = conn.ok && hits.length > 0 && hits[0].id === 'obs_key';
    results.push({
      name: '4b. 可选增强槽 2: Embedding Recall',
      status: passed ? 'PASS' : 'FAIL',
      detail: `provider=${embProvider}, connOk=${conn.ok}, latencyMs=${conn.latencyMs}, top1=${hits[0]?.id || 'none'} (score=${hits[0]?.score?.toFixed?.(3) ?? 'n/a'})`,
    });
  }

  return results;
}

async function main() {
  const apiUrl = (process.env.ARC_API_URL || '').trim();
  if (!apiUrl) {
    printUnconfiguredNotice();
    process.exit(0);
  }

  const apiKey = (process.env.ARC_API_KEY || '').trim();
  const model = (process.env.ARC_MODEL || 'gpt-4o-mini').trim();

  const telemetry = { calls: [] };
  const telemetryFetch = createTelemetryFetch(telemetry);
  const apiConfig = {
    channel: 'direct',
    baseUrl: apiUrl,
    apiKey,
    model,
    timeoutMs: 30000,
    maxRetries: 1,
    fetchImpl: telemetryFetch,
  };

  console.log('================================================================');
  console.log(`ArcLedger v2 Live-API Blind Evaluator`);
  console.log(`Primary Secondary API: ${apiUrl} (model=${model})`);
  console.log('================================================================');

  const tStart = performance.now();
  const checks = [];

  for (const fn of [
    () => runEval1QuoteAndArchivedRecall(apiConfig),
    () => runEval2EpistemicAndRestrainedToM(apiConfig),
    () => runEval3SchemaBootstrapAndExtraction(apiConfig),
  ]) {
    try {
      checks.push(await fn());
    } catch (err) {
      checks.push({
        name: fn.name || 'Live Eval Check',
        status: 'FAIL',
        detail: `Exception: ${err?.message || String(err)}`,
      });
    }
  }

  try {
    const slotChecks = await runEval4OptionalEnhancementSlots(telemetryFetch);
    checks.push(...slotChecks);
  } catch (err) {
    checks.push({
      name: '4. 可选增强槽连通性测试',
      status: 'FAIL',
      detail: `Exception: ${err?.message || String(err)}`,
    });
  }

  const totalElapsedMs = Math.round(performance.now() - tStart);

  console.log('\n[评估结果明细]');
  for (const c of checks) {
    const icon = c.status === 'PASS' ? '✅' : (c.status === 'SKIPPED' ? '⏭️' : '❌');
    console.log(`  ${icon} [${c.status}] ${c.name}`);
    console.log(`     ${c.detail}`);
  }

  const totalPromptTokens = telemetry.calls.reduce((s, c) => s + c.promptTokens, 0);
  const totalCompletionTokens = telemetry.calls.reduce((s, c) => s + c.completionTokens, 0);
  const totalTokens = telemetry.calls.reduce((s, c) => s + c.totalTokens, 0);
  const avgLatencyMs = telemetry.calls.length > 0
    ? Math.round(telemetry.calls.reduce((s, c) => s + c.latencyMs, 0) / telemetry.calls.length)
    : 0;
  const maxLatencyMs = telemetry.calls.length > 0
    ? Math.max(...telemetry.calls.map(c => c.latencyMs))
    : 0;

  console.log('\n[客观耗时与 Token 消耗报告]');
  console.log(`  HTTP 请求总次数 : ${telemetry.calls.length}`);
  console.log(`  总耗时          : ${totalElapsedMs} ms (平均单次 ${avgLatencyMs} ms, 峰值 ${maxLatencyMs} ms)`);
  console.log(`  Token 消耗      : prompt=${totalPromptTokens}, completion=${totalCompletionTokens}, total=${totalTokens}`);

  const failCount = checks.filter(c => c.status === 'FAIL').length;
  const passCount = checks.filter(c => c.status === 'PASS').length;
  const skipCount = checks.filter(c => c.status === 'SKIPPED').length;
  console.log(`\nSummary: ${passCount} PASS, ${failCount} FAIL, ${skipCount} SKIPPED`);

  if (failCount > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('[Live Eval Fatal Error]', err);
  process.exit(1);
});
