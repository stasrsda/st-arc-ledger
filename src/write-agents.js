/**
 * ArcLedger v2 Async Observer & Restrained Dialectic Reflector
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Enforces:
 * - Review Focus #3a: Quote verification against cleaned floor text, strict
 *   non-present (dream/flashback/hypothetical/ooc) guard on worldState/customTables,
 *   and safety-refusal/empty-output isolation via detectSafetyRefusal before JSON parsing.
 * - Review Focus #3b: Strict per-peer input isolation via buildPerPeerVisibleInput,
 *   restrained `no_new_anomaly` path without synthetic drama, anti-purple-prose prompt,
 *   and non-destructive Epoch compaction (archived: true, never deleted).
 * - Pre-flight Ruling 3: Optional duck-typed decisionRouter.auditWriteDraft hook.
 * - Pre-flight Ruling 5: returnRawChoice: true on all callSecondaryLLM calls so
 *   detectSafetyRefusal runs before parseRobustJson.
 */

import { cleanChatRange } from './regex-cleaner.js';
import {
  annotateMessagesForExtraction,
  verifyAndResolveQuotes,
  computeFingerprint,
  normalizeTextForCompare,
} from './message-key.js';
import { estimateTokens } from './local-search.js';
import {
  callSecondaryLLM,
  parseRobustJson,
  detectSafetyRefusal,
  assertNotTruncated,
  FOXFOLIO_ENVELOPE_RULE,
} from './llm-agents.js';
import {
  applyObserverDelta,
  applyReflectorUpdate,
} from './ledger-store.js';

const VALID_FRAMES = new Set(['present', 'flashback', 'dream', 'hypothetical', 'ooc']);
const NON_PRESENT_FRAMES = new Set(['flashback', 'dream', 'hypothetical', 'ooc']);
const DEFAULT_OBSERVER_BATCH_SIZE = 10;
const DEFAULT_STATIC_BUDGET_TOKENS = 18000;
const DEFAULT_EPOCH_TRIGGER_RATIO = 0.55;

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for non-structured-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function isSessionTokenStale(ledger, expectedSessionToken) {
  return Boolean(
    expectedSessionToken !== undefined &&
    expectedSessionToken !== null &&
    ledger?.sessionToken &&
    expectedSessionToken !== ledger.sessionToken,
  );
}

function resolveCanonicalPeerId(ledger, peerId) {
  if (!peerId || typeof peerId !== 'string') return peerId;
  let cur = peerId;
  const visited = new Set();
  while (ledger?.peers?.[cur]?.status === 'merged' && ledger.peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = ledger.peers[cur].mergedInto;
  }
  return cur;
}

function isSafetyOrEmptyChoice(rawChoice) {
  const content = typeof rawChoice?.content === 'string' ? rawChoice.content : '';
  const toolCalls = Array.isArray(rawChoice?.toolCalls) ? rawChoice.toolCalls : [];
  const trimmed = content.trim();

  if (!trimmed && toolCalls.length === 0) {
    return { blocked: true, reason: 'empty_output' };
  }

  const refusal = detectSafetyRefusal(content);
  if (refusal?.refused) {
    return { blocked: true, reason: refusal.matchedPattern || 'safety_refusal' };
  }

  if (
    rawChoice?.finishReason === 'content_filter' &&
    !trimmed.startsWith('{') &&
    !/^```(?:json)?\s*\{/i.test(trimmed)
  ) {
    return { blocked: true, reason: 'content_filter' };
  }

  return { blocked: false };
}

async function invokeAuditedLLM({
  role,
  systemPrompt,
  userPrompt,
  apiConfig,
  signal,
  expectedSessionToken,
  ledger,
}) {
  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { stale: true };
  }

  let rawChoice;
  try {
    rawChoice = await callSecondaryLLM({
      role,
      systemPrompt,
      userPrompt,
      apiConfig,
      signal,
      returnRawChoice: true,
      raceGuard: () => !isSessionTokenStale(ledger, expectedSessionToken),
    });
  } catch (err) {
    if (err?.message === 'RACE_GUARD_ABORTED' || isSessionTokenStale(ledger, expectedSessionToken)) {
      return { stale: true };
    }
    throw err;
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { stale: true };
  }

  assertNotTruncated(rawChoice, role);

  const safetyCheck = isSafetyOrEmptyChoice(rawChoice);
  if (safetyCheck.blocked) {
    return { skippedBySafety: true, reason: safetyCheck.reason };
  }

  const parsed = parseRobustJson(rawChoice.content);
  return { parsed, rawChoice };
}

function verifyObservationQuotes(obs, floorItem, floorSentenceMap, perFloorItemsByUid) {
  const verifiedQuotes = [];
  const seenKeys = new Set();

  const pushUniqueQuote = (q) => {
    const norm = normalizeTextForCompare(q.text);
    if (!norm) return;
    const key = `${q.verified ? '1' : '0'}::${norm}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    verifiedQuotes.push(q);
  };

  if (Array.isArray(obs?.quotes)) {
    for (const entry of obs.quotes) {
      if (entry == null) continue;
      const entrySpeaker = typeof entry === 'object' ? entry.speaker : undefined;
      const entryText = typeof entry === 'string' ? entry : String(entry?.text ?? '');
      const isSentenceRef = typeof entry === 'string' && (
        floorSentenceMap?.has(entry.trim()) ||
        /^M\d+\.S\d+(?:-(?:M\d+\.)?S\d+)?$/.test(entry.trim())
      );
      const quoteProbe = (typeof entry === 'string' && !isSentenceRef) ? { text: entry } : entry;
      const res = verifyAndResolveQuotes([quoteProbe], floorSentenceMap, perFloorItemsByUid);
      if (res.verifiedQuotes.length > 0) {
        for (const vq of res.verifiedQuotes) {
          pushUniqueQuote({
            speaker: entrySpeaker || vq.speaker || floorItem.speaker,
            text: vq.text,
            floor: floorItem.floor,
            verified: true,
            via: vq.via,
          });
        }
      } else if (entryText.trim()) {
        pushUniqueQuote({
          speaker: entrySpeaker || floorItem.speaker,
          text: entryText.trim(),
          floor: floorItem.floor,
          verified: false,
          via: 'unverified',
        });
      }
    }
  }

  const rawRefs = Array.isArray(obs?.quoteRefs)
    ? obs.quoteRefs
    : (Array.isArray(obs?.quote_refs) ? obs.quote_refs : []);

  if (rawRefs.length > 0) {
    const refRes = verifyAndResolveQuotes(rawRefs, floorSentenceMap, perFloorItemsByUid);
    for (const vq of refRes.verifiedQuotes) {
      pushUniqueQuote({
        speaker: vq.speaker || floorItem.speaker,
        text: vq.text,
        floor: floorItem.floor,
        verified: true,
        via: vq.via,
      });
    }
  }

  return verifiedQuotes;
}

function normalizeFrame(rawFrame, fallback = 'present') {
  if (typeof rawFrame === 'string') {
    const trimmed = rawFrame.trim().toLowerCase();
    if (VALID_FRAMES.has(trimmed)) return trimmed;
  }
  return fallback;
}

function enforceNonPresentGuard(draft) {
  const rawObs = Array.isArray(draft.observations) ? draft.observations : [];
  const draftNonPresent = NON_PRESENT_FRAMES.has(draft.frame);
  const allObsNonPresent = rawObs.length > 0 && rawObs.every(o => NON_PRESENT_FRAMES.has(o.frame));
  if (draftNonPresent || allObsNonPresent) {
    delete draft.worldUpdates;
    delete draft.customTableOps;
  }
  return draft;
}

function normalizeFloorDraft(rawDelta, floorItem, floorSentenceMap, perFloorItemsByUid) {
  const safe = rawDelta && typeof rawDelta === 'object' ? rawDelta : {};
  const frame = normalizeFrame(safe.frame, 'present');

  const rawObs = Array.isArray(safe.observations)
    ? safe.observations
    : (Array.isArray(safe.observations_add) ? safe.observations_add : []);

  const seenFloorFacts = new Set();
  const observations = [];
  for (const o of rawObs) {
    if (!o || typeof o !== 'object') continue;
    const obsFrame = normalizeFrame(o.frame, frame);
    const verifiedQuotes = verifyObservationQuotes(o, floorItem, floorSentenceMap, perFloorItemsByUid);
    let factText = String(o.fact ?? o.summary ?? o.content ?? o.description ?? o.text ?? '').trim();
    if (!factText && verifiedQuotes.length > 0) {
      factText = verifiedQuotes[0].text.slice(0, 120).trim();
    }
    if (!factText) continue;
    const dedupKey = normalizeTextForCompare(factText);
    if (dedupKey && seenFloorFacts.has(dedupKey)) continue;
    if (dedupKey) seenFloorFacts.add(dedupKey);
    observations.push({
      ...o,
      fact: factText,
      frame: obsFrame,
      knownBy: Array.isArray(o.knownBy) ? [...o.knownBy] : ['user'],
      verifiedQuotes,
    });
  }

  const draft = {
    frame,
    peerSignals: Array.isArray(safe.peerSignals)
      ? deepClone(safe.peerSignals)
      : (Array.isArray(safe.peer_signals) ? deepClone(safe.peer_signals) : []),
    observations,
    relations: Array.isArray(safe.relations) ? deepClone(safe.relations) : [],
    threads: Array.isArray(safe.threads)
      ? deepClone(safe.threads)
      : (Array.isArray(safe.threadsUpsert) ? deepClone(safe.threadsUpsert) : []),
  };

  if (safe.worldUpdates || safe.world_updates) {
    draft.worldUpdates = deepClone(safe.worldUpdates || safe.world_updates);
  }
  if (safe.customTableOps || safe.custom_table_ops) {
    draft.customTableOps = deepClone(safe.customTableOps || safe.custom_table_ops);
  }

  return enforceNonPresentGuard(draft);
}

async function consultDecisionRouter({
  decisionRouter,
  floorText,
  draft,
  presentPeers,
  isBackfill,
  signal,
}) {
  if (
    !decisionRouter ||
    typeof decisionRouter.isEnabled !== 'function' ||
    !decisionRouter.isEnabled() ||
    typeof decisionRouter.auditWriteDraft !== 'function'
  ) {
    return { proceed: true, draft };
  }

  const auditRes = await decisionRouter.auditWriteDraft({
    floorText,
    draft: deepClone(draft),
    presentPeers: Array.isArray(presentPeers) ? [...presentPeers] : [],
    isBackfill: Boolean(isBackfill),
    signal,
  });

  if (!auditRes || auditRes.fallback === true) {
    return { proceed: true, draft };
  }

  if (auditRes.ok === false) {
    return {
      proceed: false,
      rejectReason: auditRes.rejectReason || 'rejected_by_decision_router',
    };
  }

  const audited = deepClone(draft);
  if (typeof auditRes.frame === 'string' && VALID_FRAMES.has(auditRes.frame.trim().toLowerCase())) {
    const overrideFrame = auditRes.frame.trim().toLowerCase();
    audited.frame = overrideFrame;
    for (const obs of audited.observations || []) {
      obs.frame = overrideFrame;
    }
  }

  if (auditRes.knownByOverrides && typeof auditRes.knownByOverrides === 'object') {
    for (const obs of audited.observations || []) {
      if (obs.id && Array.isArray(auditRes.knownByOverrides[obs.id])) {
        obs.knownBy = [...auditRes.knownByOverrides[obs.id]];
      }
    }
  }

  return { proceed: true, draft: enforceNonPresentGuard(audited) };
}

export function buildObserverSystemPrompt(isMultiFloor = true) {
  return [
    '你是角色扮演记忆系统的「异步观察员 (Observer)」。请严格基于给定的已清洗楼层文本提取客观事实增量，仅输出合法 JSON，严禁输出文学描写、抒情套话或多余解释。',
    '核心规则：',
    '1. 严禁虚构台词或引用：优先使用句子编号 quoteRefs（如 "M0.S1"），若提供 quotes 则必须逐字摘自正文，不得改写或引用被剥离的思考内容。',
    '2. 严格区分叙述框架 frame：present（当前主线现实）、dream（梦境）、flashback（回忆/闪回）、hypothetical（假设/推演）、ooc（场外）。非 present 楼层严禁输出 worldUpdates 或 customTableOps。',
    '3. 严格标注信息边界 visibility（spoken | private_to_subset | inner_only）与 knownBy（确切知晓该事实的角色 ID 列表，含 "user"）。',
    '4. 档案白话硬规范（禁八股）：fact、心境、态度、心结必须用平实客观的史官/刑侦档案短语，只记录具体言行、筹码与立场，严禁网文腔、成语堆砌或心理套话（❌「心中五味杂陈」「神色莫测」「一丝不易察觉的涟漪」→ ✅「因药库欠银戒备，暂观望」「当面答应借粮，要求三日后立字据」）。',
    '5. observations[] 每项必填字段：{ "id": "obs_<楼层>_<序号>", "category": "event|promise|secret|state", "frame": "present", "visibility": "spoken|private_to_subset|inner_only", "knownBy": ["user", ...], "fact": "必填，一句完整客观事实摘要（严禁留空或改用其他字段名）", "quoteRefs": ["M0.S1"] }。短用户消息（1~2句）最多提炼 1 条观察，严禁拆成重复条目。peerSignals[] 每项必须使用 "id"（优先复用 knownPeers 中的 id）和 "name"（角色名），不得改用 peerId 或留空；剧情中新出现且有正式姓名/明确身份的新人物可自动收录（默认 tier: "transient"），无名龙套（如「两个婆子」「路人」「衙役甲」）严禁建档。更新 customTableOps 中的长文本描写列（如外貌/体态/衣着/变化记录）时：若 matchedWorldbookEntries 提供了本楼出场/提及角色的世界书设定且该角色尚未入表或表内仅有「待揭示」占位符，请先完整摘录世界书中的具体外貌/体态/衣着/饰物/生辰等原文细节填入（可写数百字长文本），再叠加本楼变化；已有详尽描写时仅追加/更新变化，切勿覆盖缩写成一句概括。',
    isMultiFloor
      ? '6. 本次为多楼层批量提取，请按 { "floors": [ { "floor": 楼层号, "frame": "...", "peerSignals": [], "observations": [], "relations": [], "threads": [], "worldUpdates": {}, "customTableOps": [] } ] } 格式输出，且必须覆盖输入 floors 中的每一楼。'
      : '6. 本次为单楼层提取，请按 { "frame": "...", "peerSignals": [], "observations": [], "relations": [], "threads": [], "worldUpdates": {}, "customTableOps": [] } 格式输出。',
    `7. ${FOXFOLIO_ENVELOPE_RULE}`,
  ].join('\n');
}

function selectRelevantWorldbookEntriesForBatch(worldInfoEntries, annotatedText, ledger, maxChars = 48000) {
  if (!Array.isArray(worldInfoEntries) || worldInfoEntries.length === 0) return '';
  const textLower = String(annotatedText || '').toLowerCase();
  const presentPeerTerms = new Set();
  const presentIds = Array.isArray(ledger?.worldState?.sceneState?.presentPeers)
    ? ledger.worldState.sceneState.presentPeers
    : [];
  for (const pid of presentIds) {
    const p = ledger?.peers?.[pid];
    if (!p) continue;
    if (p.name && p.name.length >= 2) presentPeerTerms.add(p.name.toLowerCase());
    for (const a of p.aliases || []) {
      if (typeof a === 'string' && a.trim().length >= 2) presentPeerTerms.add(a.trim().toLowerCase());
    }
  }

  const matched = [];
  for (const entry of worldInfoEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.disable === true || entry.enabled === false) continue;
    const rawKeys = Array.isArray(entry.key) ? entry.key : (Array.isArray(entry.keys) ? entry.keys : []);
    const cleanKeys = rawKeys.map(k => String(k || '').trim()).filter(Boolean);
    const title = String(entry.comment || entry.title || '').trim();
    const body = String(entry.content || entry.entry || '').trim();
    if (!body) continue;
    if (/\[mvu_update\]|<script\b/i.test(title) || (/JSONPatch/i.test(body) && /UpdateVariable/i.test(body))) {
      continue;
    }

    const baseTitle = title.replace(/_(?:SFW|NSFW)$/i, '').trim();
    const probeTerms = [
      ...cleanKeys.filter(k => k.length >= 2),
      ...(baseTitle.length >= 2 ? [baseTitle] : []),
    ];
    if (probeTerms.length === 0) continue;

    const hitInText = probeTerms.some(t => textLower.includes(t.toLowerCase()));
    const hitPresent = !hitInText && probeTerms.some(t => presentPeerTerms.has(t.toLowerCase()));
    if (!hitInText && !hitPresent) continue;

    const keyTag = cleanKeys.length > 0 ? ` (keys: ${cleanKeys.join(', ')})` : '';
    const formatted = title ? `[${title}]${keyTag}\n${body}` : body;
    matched.push({ formatted, priority: hitInText ? 1 : 0 });
  }

  if (matched.length === 0) return '';
  matched.sort((a, b) => b.priority - a.priority);

  const parts = [];
  let total = 0;
  const sep = '\n---\n';
  for (const m of matched) {
    const needSep = parts.length > 0 ? sep.length : 0;
    const rem = maxChars - total - needSep;
    if (rem <= 0) break;
    if (m.formatted.length <= rem) {
      parts.push(m.formatted);
      total += needSep + m.formatted.length;
    } else {
      parts.push(m.formatted.slice(0, rem));
      break;
    }
  }
  return parts.join(sep);
}

function buildObserverUserPrompt({ ledger, batchItems, annotatedText, mvuDeltasByFloor, worldInfoEntries = [] }) {
  const knownPeers = Object.values(ledger?.peers || {})
    .filter(p => p && p.status !== 'merged')
    .map(p => ({ id: p.id, name: p.name, aliases: p.aliases || [], tier: p.tier }));

  const customTableSchemas = Object.values(ledger?.customTables || {})
    .filter(t => t?.schema)
    .map(t => ({
      tableId: t.schema.tableId,
      name: t.schema.name,
      primaryKey: t.schema.primaryKey,
      columns: (t.schema.columns || []).map(c => c.key),
    }));

  const mvuContext = {};
  if (mvuDeltasByFloor) {
    for (const item of batchItems) {
      const delta = mvuDeltasByFloor instanceof Map
        ? mvuDeltasByFloor.get(item.floor)
        : mvuDeltasByFloor[item.floor];
      if (delta !== undefined) mvuContext[item.floor] = delta;
    }
  }

  const matchedWorldbookEntries = selectRelevantWorldbookEntriesForBatch(worldInfoEntries, annotatedText, ledger);

  return JSON.stringify({
    floors: batchItems.map(item => item.floor),
    annotatedText,
    knownPeers,
    presentPeers: ledger?.worldState?.sceneState?.presentPeers || [],
    customTableSchemas,
    ...(matchedWorldbookEntries ? { matchedWorldbookEntries } : {}),
    ...(Object.keys(mvuContext).length > 0 ? { mvuDeltasByFloor: mvuContext } : {}),
  });
}

const OBSERVER_RECOGNIZED_ROOT_KEYS = [
  'floors',
  'frame',
  'observations',
  'observations_add',
  'peerSignals',
  'peer_signals',
  'relations',
  'threads',
  'threadsUpsert',
  'worldUpdates',
  'world_updates',
  'customTableOps',
  'custom_table_ops',
];

function validateObserverPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回结果不是合法对象，已拒绝写入');
  }
  const hasRecognizedKey = OBSERVER_RECOGNIZED_ROOT_KEYS.some(k => k in parsed);
  if (!hasRecognizedKey) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回缺少规定字段（floors/observations/frame等），已拒绝写入');
  }
  if ('floors' in parsed && !Array.isArray(parsed.floors)) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回的 floors 字段不是数组，已拒绝写入');
  }
}

function resolveBatchFloorDeltas(parsed, batchFloors) {
  const byFloor = new Map();
  if (Array.isArray(parsed?.floors)) {
    parsed.floors.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const fNum = Number.isFinite(Number(entry.floor)) ? Math.floor(Number(entry.floor)) : batchFloors[idx];
      if (Number.isFinite(fNum)) byFloor.set(fNum, entry);
    });
    return byFloor;
  }

  if (batchFloors.length === 1) {
    byFloor.set(batchFloors[0], parsed);
    return byFloor;
  }

  const targetFloor = batchFloors[batchFloors.length - 1];
  for (const f of batchFloors) {
    byFloor.set(f, f === targetFloor ? parsed : { frame: 'present', observations: [] });
  }
  return byFloor;
}

/**
 * Strictly isolates ledger state visible to a single peer.
 * Never exposes `inner_only` observations, other peers' secrets/relations,
 * or threads where `peerId` is absent from `knownBy`.
 *
 * @param {object} ledger
 * @param {string} peerId
 * @returns {{ peer: object|null, visibleObservations: Array<object>, relations: Array<object>, visibleThreads: Array<object> }}
 */
export function buildPerPeerVisibleInput(ledger, peerId) {
  if (!ledger || !peerId) {
    return { peer: null, visibleObservations: [], relations: [], visibleThreads: [] };
  }

  const canonicalId = resolveCanonicalPeerId(ledger, peerId);
  const rawPeer = ledger.peers?.[canonicalId] || null;
  if (!rawPeer) {
    return { peer: null, visibleObservations: [], relations: [], visibleThreads: [] };
  }

  const visibleObservations = (ledger.observations || [])
    .filter(obs => (
      obs &&
      obs.archived !== true &&
      obs.visibility !== 'inner_only' &&
      Array.isArray(obs.knownBy) &&
      obs.knownBy.includes(canonicalId)
    ))
    .map(obs => deepClone(obs));

  const relations = (ledger.relations || [])
    .filter(rel => rel && rel.fromId === canonicalId)
    .map(rel => deepClone(rel));

  const visibleThreads = (ledger.threads || [])
    .filter(th => th && Array.isArray(th.knownBy) && th.knownBy.includes(canonicalId))
    .map(th => deepClone(th));

  return {
    peer: deepClone(rawPeer),
    visibleObservations,
    relations,
    visibleThreads,
  };
}

/**
 * Runs batched Observer extraction on archived/eligible chat floors.
 *
 * @param {object} params
 * @returns {Promise<{ processedFloors: number[], skippedBySafety: number[], errors: Array<{ floor: number, message: string }> }>}
 */
export async function runObserverBatch({
  ledger,
  chat,
  floors,
  apiConfig,
  nativeRegex,
  cleanerOptions,
  mvuDeltasByFloor,
  decisionRouter,
  expectedSessionToken,
  isBackfill = false,
  batchSize = DEFAULT_OBSERVER_BATCH_SIZE,
  customSystemPrompt = '',
  worldInfoEntries = [],
  signal,
} = {}) {
  const result = {
    processedFloors: [],
    skippedBySafety: [],
    errors: [],
  };

  if (!ledger || !Array.isArray(chat) || !Array.isArray(floors) || floors.length === 0) {
    return result;
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return result;
  }

  const targetFloors = Array.from(
    new Set(
      floors
        .map(f => Math.floor(Number(f)))
        .filter(f => Number.isFinite(f) && f >= 0 && f < chat.length),
    ),
  ).sort((a, b) => a - b);

  if (targetFloors.length === 0) return result;

  const minFloor = targetFloors[0];
  const maxFloor = targetFloors[targetFloors.length - 1];
  const cleanedRows = cleanChatRange(chat, minFloor, maxFloor, {
    ...(cleanerOptions || {}),
    ...(nativeRegex ? { nativeRegex } : {}),
  });

  const cleanedByFloor = new Map(cleanedRows.map(row => [row.floor, row]));
  const eligibleItems = [];

  for (const f of targetFloors) {
    const row = cleanedByFloor.get(f);
    if (!row) continue;
    const msg = chat[f];
    const swipeId = msg?.swipe_id ?? 0;
    const branchUid = `floor_${f}_sw_${swipeId}`;
    eligibleItems.push({
      floor: f,
      swipeId,
      branchUid,
      speaker: row.name,
      isUser: row.isUser,
      rawText: row.text,
      cleanText: normalizeTextForCompare(row.text),
      fingerprint: computeFingerprint(row.text),
    });
  }

  if (eligibleItems.length === 0) return result;

  const effectiveBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_OBSERVER_BATCH_SIZE));
  for (let start = 0; start < eligibleItems.length; start += effectiveBatchSize) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return result;
    }

    const batchItems = eligibleItems.slice(start, start + effectiveBatchSize);
    const batchFloors = batchItems.map(item => item.floor);
    const { annotatedText, sentenceMap } = annotateMessagesForExtraction(batchItems);
    const itemByFloor = new Map(batchItems.map(item => [item.floor, item]));

    const systemPrompt = String(customSystemPrompt || '').trim() || buildObserverSystemPrompt(batchItems.length > 1);
    const userPrompt = buildObserverUserPrompt({
      ledger,
      batchItems,
      annotatedText,
      mvuDeltasByFloor,
      worldInfoEntries,
    });

    let llmOutcome;
    try {
      llmOutcome = await invokeAuditedLLM({
        role: 'observer',
        systemPrompt,
        userPrompt,
        apiConfig,
        signal,
        expectedSessionToken,
        ledger,
      });
    } catch (err) {
      if (err?.name === 'AssertionError' || err?.code === 'ERR_ASSERTION') throw err;
      for (const f of batchFloors) {
        result.errors.push({ floor: f, message: err?.message || 'Observer LLM call failed' });
      }
      continue;
    }

    if (llmOutcome.stale) {
      return result;
    }

    if (llmOutcome.skippedBySafety) {
      for (const item of batchItems) {
        if (isSessionTokenStale(ledger, expectedSessionToken)) {
          return result;
        }
        const applied = applyObserverDelta(
          ledger,
          item.floor,
          {},
          {
            floorFingerprint: item.fingerprint,
            swipeId: item.swipeId,
            expectedSessionToken,
            status: 'skipped_by_safety',
          },
        );
        if (applied.applied) {
          result.skippedBySafety.push(item.floor);
        }
      }
      continue;
    }

    try {
      validateObserverPayload(llmOutcome.parsed);
    } catch (err) {
      for (const f of batchFloors) {
        result.errors.push({ floor: f, message: err?.message || 'Observer payload schema invalid' });
      }
      continue;
    }

    const deltaByFloor = resolveBatchFloorDeltas(llmOutcome.parsed, batchFloors);

    for (const floorNum of batchFloors) {
      if (isSessionTokenStale(ledger, expectedSessionToken)) {
        return result;
      }

      const floorItem = itemByFloor.get(floorNum);
      const rawFloorDelta = deltaByFloor.get(floorNum) || { frame: 'present', observations: [] };

      const perFloorItemsByUid = new Map([[floorItem.branchUid, floorItem]]);
      const perFloorSentenceMap = new Map();
      for (const [refId, entry] of sentenceMap.entries()) {
        if (entry.floor === floorNum) {
          perFloorSentenceMap.set(refId, entry);
        }
      }

      const draft = normalizeFloorDraft(
        rawFloorDelta,
        floorItem,
        perFloorSentenceMap,
        perFloorItemsByUid,
      );

      const presentPeers =
        draft.worldUpdates?.sceneState?.presentPeers ||
        ledger?.worldState?.sceneState?.presentPeers ||
        draft.peerSignals.map(p => p.id).filter(Boolean);

      const hasAuditablePayload =
        (draft.observations && draft.observations.length > 0) ||
        Boolean(draft.worldUpdates) ||
        (draft.customTableOps && draft.customTableOps.length > 0);

      const audit = hasAuditablePayload
        ? await consultDecisionRouter({
            decisionRouter,
            floorText: floorItem.rawText,
            draft,
            presentPeers,
            isBackfill,
            signal,
          })
        : { proceed: true, draft };

      if (isSessionTokenStale(ledger, expectedSessionToken)) {
        return result;
      }

      if (!audit.proceed) {
        result.errors.push({ floor: floorNum, message: audit.rejectReason });
        continue;
      }

      const commitRes = applyObserverDelta(
        ledger,
        floorNum,
        audit.draft,
        {
          floorFingerprint: floorItem.fingerprint,
          swipeId: floorItem.swipeId,
          expectedSessionToken,
        },
      );

      if (commitRes.reason === 'stale_session_token') {
        return result;
      }

      if (commitRes.applied) {
        result.processedFloors.push(floorNum);
      }
    }
  }

  return result;
}

export function buildReflectorSystemPrompt() {
  return [
    '你是角色扮演记忆系统的「克制型辩证反思器 (Restrained Dialectic Reflector)」。请仅输出合法 JSON，严禁使用华丽辞藻、文学腔、煽情修辞或过度戏剧化推断（no purple prose or melodramatic narration）。',
    '核心原则：',
    '1. 严格克制：仅依据当前角色可见的 observations、relations 和 threads 进行客观审视。若没有真实的新增矛盾、立场转变或未解心结，必须直接输出 { "peerId": "...", "status": "no_new_anomaly" }，严禁强行编造冲突、怀疑或心结。',
    '2. 信息隔离：你只能使用本次输入中提供的该角色已知信息，不得臆测其不知情的秘密。',
    '3. 档案白话硬规范（禁 AI 八股）：currentMindset、surfaceAttitude、innerAttitude 必须为 15 字以内的白话档案短语，只写明确动机、顾虑或行为立场；严禁一切网文/心理描写套话与抽象成语（❌「心中泛起一丝不易察觉的涟漪」「眼神微沉、五味杂陈」「暗流涌动、心绪复杂」→ ✅「因药库欠银戒备，暂观望」「表面客套，防对方赖账」「认可对方能干，愿继续合作」）。',
    '4. 若确有状态更新，输出格式为：{ "peerId": "...", "status": "updated", "currentMindset": "≤15字白话短语", "summary": "可选精炼事实摘要", "epistemicNotes": [], "relationUpdates": [{ "fromId": "...", "toId": "...", "surfaceAttitude": "≤15字白话短语", "innerAttitude": "≤15字白话短语", "emotionalArc": "可选，严格依据既有亲疏关系与真实剧情归纳的客观演变（严禁套用‘初遇戒备’等固定模板）", "openKnots": [] }], "threadUpdates": [], "aliasProposals": [{ "fromId": "...", "toId": "...", "reason": "..." }] }。',
    `5. ${FOXFOLIO_ENVELOPE_RULE}`,
  ].join('\n');
}

export function buildEpochCompactorSystemPrompt() {
  return [
    '你是角色扮演记忆系统的「宏观篇章压缩器 (Epoch Compactor)」。请仅输出合法 JSON，严禁华丽文学腔或网文八股（严禁「风云突变」「暗流涌动」「命运的齿轮」等套话）。',
    '任务：用平实克制的史官/纪事档案体，将提供的早期观察记录浓缩为一个客观宏观篇章摘要，只保留时间/地点/人物/因果转折与代表性引言 ID。',
    '输出格式：{ "title": "简洁纪事标题", "summary": "客观纪事总结", "keyTurns": [], "consequences": [], "representativeQuoteIds": [] }。',
    FOXFOLIO_ENVELOPE_RULE,
  ].join('\n');
}

function estimateObservationTokens(obs) {
  const quotesText = Array.isArray(obs?.verifiedQuotes)
    ? obs.verifiedQuotes.map(q => q?.text || '').join(' ')
    : '';
  return estimateTokens(`${obs?.fact || ''} ${quotesText}`.trim());
}

async function runEpochCompactionIfNeeded({
  ledger,
  currentFloor,
  apiConfig,
  staticBudgetTokens,
  expectedSessionToken,
  customEpochPrompt = '',
  signal,
}) {
  const budget = Number.isFinite(staticBudgetTokens) && staticBudgetTokens > 0
    ? staticBudgetTokens
    : DEFAULT_STATIC_BUDGET_TOKENS;
  const triggerTokens = Math.floor(budget * DEFAULT_EPOCH_TRIGGER_RATIO);

  const activeObs = (ledger.observations || [])
    .filter(o => o && o.archived !== true)
    .slice()
    .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

  if (activeObs.length < 2) return { epoch: null };

  const tokenSizes = activeObs.map(estimateObservationTokens);
  const totalTokens = tokenSizes.reduce((acc, n) => acc + n, 0);
  if (totalTokens <= triggerTokens) return { epoch: null };

  const targetRemainingTokens = Math.floor(triggerTokens * 0.6);
  const maxFoldCount = activeObs.length - 1;
  const minFoldCount = Math.min(2, maxFoldCount);

  const foldedObs = [];
  let remainingTokens = totalTokens;
  for (let i = 0; i < maxFoldCount; i++) {
    if (foldedObs.length >= minFoldCount && remainingTokens <= targetRemainingTokens) {
      break;
    }
    foldedObs.push(activeObs[i]);
    remainingTokens -= tokenSizes[i];
  }

  if (foldedObs.length === 0) return { epoch: null };

  const llmOutcome = await invokeAuditedLLM({
    role: 'epoch_compactor',
    systemPrompt: String(customEpochPrompt || '').trim() || buildEpochCompactorSystemPrompt(),
    userPrompt: JSON.stringify({
      observations: foldedObs.map(o => ({
        id: o.id,
        floor: o.sourceFloor,
        frame: o.frame,
        category: o.category,
        fact: o.fact,
        knownBy: o.knownBy,
      })),
    }),
    apiConfig,
    signal,
    expectedSessionToken,
    ledger,
  });

  if (llmOutcome.stale) return { stale: true };
  if (llmOutcome.skippedBySafety) return { epoch: null };

  const parsed = llmOutcome.parsed;
  return {
    epoch: {
      ...(typeof parsed.id === 'string' && parsed.id.trim() ? { id: parsed.id.trim() } : {}),
      title: typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim()
        : `Epoch ${(ledger.epochs?.length || 0) + 1}`,
      startFloor: foldedObs[0].sourceFloor ?? 0,
      endFloor: foldedObs[foldedObs.length - 1].sourceFloor ?? (currentFloor ?? 0),
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      keyTurns: Array.isArray(parsed.keyTurns) ? parsed.keyTurns : [],
      consequences: Array.isArray(parsed.consequences) ? parsed.consequences : [],
      representativeQuoteIds: Array.isArray(parsed.representativeQuoteIds) ? parsed.representativeQuoteIds : [],
      foldedObservationIds: foldedObs.map(o => o.id),
    },
  };
}

/**
 * Runs per-peer knownBy-isolated Dialectic Reflection and optional Epoch compaction.
 *
 * @param {object} params
 * @returns {Promise<{ ran: boolean, noNewAnomalyPeers: string[], updatedRelations: number, createdEpochId?: string, aliasProposals: Array<{ fromId: string, toId: string, reason?: string }> }>}
 */
export async function runDialecticReflector({
  ledger,
  currentFloor,
  apiConfig,
  epochApiConfig = null,
  decisionRouter,
  staticBudgetTokens = DEFAULT_STATIC_BUDGET_TOKENS,
  expectedSessionToken,
  onlyTouchedPeers = false,
  customSystemPrompt = '',
  customEpochPrompt = '',
  signal,
} = {}) {
  const emptyResult = {
    ran: false,
    noNewAnomalyPeers: [],
    updatedRelations: 0,
    aliasProposals: [],
    errors: [],
  };

  if (!ledger || !apiConfig) return emptyResult;
  if (isSessionTokenStale(ledger, expectedSessionToken)) return emptyResult;

  const activePeers = Object.values(ledger.peers || {}).filter(
    p => p && p.id !== 'user' && p.status === 'active',
  );

  const systemPrompt = String(customSystemPrompt || '').trim() || buildReflectorSystemPrompt();
  const noNewAnomalyPeers = [];
  const peerReflections = [];
  const relationUpdates = [];
  const threadUpdates = [];
  const aliasProposals = [];
  const errors = [];
  let hadLlmWork = false;

  const lastReflFloor = Number.isInteger(ledger.lastReflectorFloor) ? ledger.lastReflectorFloor : -1;
  for (const peer of activePeers) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return emptyResult;
    }

    const visibleInput = buildPerPeerVisibleInput(ledger, peer.id);
    if (!visibleInput.peer) continue;
    if (onlyTouchedPeers) {
      const hasRelevantObs = visibleInput.visibleObservations.some(
        obs => (obs.sourceFloor ?? 0) > lastReflFloor,
      );
      if (!hasRelevantObs) continue;
    }

    const userPrompt = JSON.stringify({
      currentFloor,
      peer: visibleInput.peer,
      visibleObservations: visibleInput.visibleObservations,
      relations: visibleInput.relations,
      visibleThreads: visibleInput.visibleThreads,
    });

    let llmOutcome;
    try {
      llmOutcome = await invokeAuditedLLM({
        role: 'reflector',
        systemPrompt,
        userPrompt,
        apiConfig,
        signal,
        expectedSessionToken,
        ledger,
      });
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        err?.name === 'AssertionError' ||
        err?.code === 'ERR_ASSERTION' ||
        err?.code === 'STRICT_SLOT_HALT' ||
        msg.startsWith('STRICT_SLOT_HALT')
      ) {
        throw err;
      }
      errors.push({ peerId: peer.id, message: msg || 'Reflector LLM call failed' });
      continue;
    }

    if (llmOutcome.stale) {
      return emptyResult;
    }

    if (llmOutcome.skippedBySafety) {
      continue;
    }
    hadLlmWork = true;

    const parsed = llmOutcome.parsed;
    const resolvedPeerId = resolveCanonicalPeerId(ledger, parsed.peerId || peer.id);

    if (parsed.status === 'no_new_anomaly') {
      noNewAnomalyPeers.push(resolvedPeerId);
      continue;
    }

    peerReflections.push({
      ...parsed,
      peerId: resolvedPeerId,
    });

    if (Array.isArray(parsed.relationUpdates)) {
      for (const rel of parsed.relationUpdates) {
        if (!rel || typeof rel !== 'object') continue;
        // Enforce peer ownership: peer reflection may only update outgoing relations from itself
        if (rel.fromId && resolveCanonicalPeerId(ledger, rel.fromId) !== resolvedPeerId) continue;
        relationUpdates.push({
          ...rel,
          fromId: resolvedPeerId,
        });
      }
    }

    if (Array.isArray(parsed.threadUpdates)) {
      for (const th of parsed.threadUpdates) {
        if (th && typeof th === 'object') threadUpdates.push(th);
      }
    }

    if (Array.isArray(parsed.aliasProposals)) {
      for (const prop of parsed.aliasProposals) {
        if (prop && typeof prop === 'object' && prop.fromId && prop.toId) {
          aliasProposals.push({
            fromId: prop.fromId,
            toId: prop.toId,
            ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          });
        }
      }
    }
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return emptyResult;
  }

  const compactionOutcome = await runEpochCompactionIfNeeded({
    ledger,
    currentFloor,
    apiConfig: epochApiConfig || apiConfig,
    staticBudgetTokens,
    expectedSessionToken,
    customEpochPrompt,
    signal,
  });

  if (compactionOutcome.stale || isSessionTokenStale(ledger, expectedSessionToken)) {
    return emptyResult;
  }

  if (!hadLlmWork && !compactionOutcome.epoch) {
    return { ...emptyResult, errors };
  }

  let updatePayload = {
    peerReflections,
    relationUpdates,
    threadUpdates,
    ...(compactionOutcome.epoch ? { epoch: compactionOutcome.epoch } : {}),
  };

  if (
    decisionRouter &&
    typeof decisionRouter.isEnabled === 'function' &&
    decisionRouter.isEnabled() &&
    typeof decisionRouter.auditWriteDraft === 'function'
  ) {
    const auditRes = await decisionRouter.auditWriteDraft({
      floorText: '',
      draft: deepClone(updatePayload),
      presentPeers: activePeers.map(p => p.id),
      isBackfill: false,
      signal,
    });

    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return emptyResult;
    }

    if (auditRes && !auditRes.fallback && auditRes.ok === false) {
      return {
        ran: false,
        noNewAnomalyPeers,
        updatedRelations: 0,
        aliasProposals,
      };
    }
  }

  const commitRes = applyReflectorUpdate(ledger, updatePayload, {
    currentFloor,
    expectedSessionToken,
  });

  if (!commitRes.applied) {
    return emptyResult;
  }

  return {
    ran: true,
    noNewAnomalyPeers,
    updatedRelations: relationUpdates.length,
    ...(commitRes.createdEpochId ? { createdEpochId: commitRes.createdEpochId } : {}),
    aliasProposals,
    errors,
  };
}
