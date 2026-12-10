/**
 * ArcLedger v2 AI Card Schema Bootstrap & Table Templates
 *
 * Proposes card-specific custom ledger tables + initial world/NPC seeds while respecting
 * MVU-managed fields (read-only deduplication) and P0 entity/field locks.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import { detectMVUEnvironment, extractMvuFromCharacterScripts } from './mvu-bridge.js';
import {
  callSecondaryLLM,
  parseRobustJson,
  detectSafetyRefusal,
  assertNotTruncated,
  FOXFOLIO_ENVELOPE_RULE,
} from './llm-agents.js';
import {
  upsertCustomTableSchema,
  deleteCustomTableSchema,
  upsertCustomTableRow,
} from './ledger-store.js';
import { generateShortUid } from './message-key.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WORLDBOOK_DIGEST_CHARS = 6000;
const VALID_COLUMN_TYPES = new Set(['string', 'number', 'boolean', 'enum', 'array']);
const VALID_PEER_TIERS = new Set(['transient', 'recurring', 'core']);
const VALID_PEER_STATUSES = new Set(['active', 'dormant', 'deceased', 'merged']);

function dedupeStrings(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function flattenLeafKeys(obj, prefix = '', out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    if (prefix) out.push(prefix);
    return out;
  }
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    if (prefix) out.push(prefix);
    return out;
  }
  for (const [key, val] of entries) {
    const cleanKey = String(key).trim();
    if (!cleanKey) continue;
    const path = prefix ? `${prefix}.${cleanKey}` : cleanKey;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      flattenLeafKeys(val, path, out);
    } else {
      out.push(path);
    }
  }
  return dedupeStrings(out);
}

function buildWorldbookDigest(worldInfoEntries, maxChars = MAX_WORLDBOOK_DIGEST_CHARS, { priorityTerms = [] } = {}) {
  if (typeof worldInfoEntries === 'string') {
    return worldInfoEntries.trim().slice(0, maxChars);
  }
  if (!Array.isArray(worldInfoEntries) || worldInfoEntries.length === 0) {
    return '';
  }

  const terms = Array.isArray(priorityTerms)
    ? priorityTerms.map(t => String(t || '').trim().toLowerCase()).filter(t => t.length >= 2)
    : [];

  const scored = [];
  for (let idx = 0; idx < worldInfoEntries.length; idx++) {
    const entry = worldInfoEntries[idx];
    if (!entry) continue;
    if (typeof entry === 'object' && (entry.disable === true || entry.enabled === false)) {
      continue;
    }

    let formatted = '';
    let titleAndKeysLower = '';
    if (typeof entry === 'string') {
      formatted = entry.trim();
      titleAndKeysLower = formatted.slice(0, 120).toLowerCase();
    } else if (typeof entry === 'object') {
      const rawKeys = Array.isArray(entry.key)
        ? entry.key
        : (Array.isArray(entry.keys) ? entry.keys : []);
      const cleanKeys = rawKeys.map(k => String(k || '').trim()).filter(Boolean);
      const title = String(entry.comment || entry.title || cleanKeys.join(', ') || '').trim();
      const keyTag = cleanKeys.length > 0 ? ` (keys/aliases: ${cleanKeys.join(', ')})` : '';
      const body = String(entry.content || entry.entry || '').trim();
      if (!title && !body) continue;
      if (/\[mvu_update\]|<script\b/i.test(title) || (/JSONPatch/i.test(body) && /UpdateVariable/i.test(body))) {
        continue;
      }
      formatted = title ? `[${title}]${keyTag} ${body}` : body;
      titleAndKeysLower = `${title} ${cleanKeys.join(' ')}`.toLowerCase();
    }

    if (!formatted) continue;
    const isPriority = terms.length > 0 && terms.some(t => titleAndKeysLower.includes(t));
    scored.push({ formatted, isPriority, idx });
  }

  if (terms.length > 0) {
    scored.sort((a, b) => (b.isPriority ? 1 : 0) - (a.isPriority ? 1 : 0) || a.idx - b.idx);
  }

  const parts = [];
  let totalLen = 0;
  const separator = '\n---\n';

  for (const { formatted } of scored) {
    const neededSep = parts.length > 0 ? separator.length : 0;
    const remaining = maxChars - totalLen - neededSep;
    if (remaining <= 0) break;

    if (formatted.length <= remaining) {
      parts.push(formatted);
      totalLen += neededSep + formatted.length;
    } else {
      parts.push(formatted.slice(0, remaining));
      totalLen = maxChars;
      break;
    }
  }

  return parts.join(separator).slice(0, maxChars);
}

function buildCharacterCardDigest(characterCard) {
  if (!characterCard) return {};
  if (typeof characterCard === 'string') {
    return { summary: characterCard.trim().slice(0, 20000) };
  }
  if (typeof characterCard !== 'object') return {};

  const data = characterCard.data && typeof characterCard.data === 'object' ? characterCard.data : characterCard;
  const pick = (val, limit) => (typeof val === 'string' ? val.trim().slice(0, limit) : '');

  return {
    name: pick(characterCard.name || data.name, 200),
    description: pick(characterCard.description || data.description, 20000),
    personality: pick(characterCard.personality || data.personality, 10000),
    scenario: pick(characterCard.scenario || data.scenario, 15000),
    first_mes: pick(characterCard.first_mes || data.first_mes, 25000),
  };
}

function normalizeTableId(rawId, usedIds, index) {
  let slug = String(rawId || '')
    .trim()
    .replace(/^tbl_/i, '')
    .replace(/[\s./]+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');

  if (!slug) {
    slug = `custom_${index + 1}`;
  }

  const baseId = `tbl_${slug}`;
  let candidate = baseId;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${baseId}_${suffix}`;
    suffix++;
  }
  usedIds.add(candidate);
  return candidate;
}

function normalizeCustomTableSchema(raw, usedIds, index, defaultCreatedBy = 'ai_bootstrap') {
  if (!raw || typeof raw !== 'object') return null;

  const rawCols = Array.isArray(raw.columns) ? raw.columns : [];
  const seenColKeys = new Set();
  const columns = [];
  for (const col of rawCols) {
    if (!col || typeof col !== 'object') continue;
    const key = String(col.key || '').trim();
    if (!key || UNSAFE_KEYS.has(key) || seenColKeys.has(key)) continue;
    seenColKeys.add(key);
    const typeCandidate = String(col.type || 'string').trim().toLowerCase();
    columns.push({
      key,
      label: String(col.label || key).trim() || key,
      type: VALID_COLUMN_TYPES.has(typeCandidate) ? typeCandidate : 'string',
      required: Boolean(col.required),
    });
  }

  if (columns.length === 0) return null;

  const tableId = normalizeTableId(raw.tableId || raw.id || raw.name, usedIds, index);
  const rawPk = String(raw.primaryKey || '').trim();
  const primaryKey = seenColKeys.has(rawPk) ? rawPk : columns[0].key;
  const maxRowsNum = Number(raw.maxRowsInPrefix);

  return {
    tableId,
    name: String(raw.name || tableId).trim() || tableId,
    description: String(raw.description || '').trim(),
    primaryKey,
    columns,
    updateRule: String(raw.updateRule || '').trim(),
    injectInPrefix: raw.injectInPrefix !== false,
    maxRowsInPrefix: Number.isFinite(maxRowsNum) && maxRowsNum > 0 ? Math.floor(maxRowsNum) : 60,
    createdBy: String(raw.createdBy || defaultCreatedBy).trim() || defaultCreatedBy,
  };
}

function normalizeTableList(rawTables, defaultCreatedBy = 'ai_bootstrap') {
  if (!Array.isArray(rawTables)) return [];
  const usedIds = new Set();
  const normalized = [];
  for (let i = 0; i < rawTables.length; i++) {
    const schema = normalizeCustomTableSchema(rawTables[i], usedIds, i, defaultCreatedBy);
    if (schema) normalized.push(schema);
  }
  return normalized;
}

function isFieldLocked(entity, field) {
  if (!entity) return false;
  if (entity.userLocked === true) return true;
  return Array.isArray(entity.lockedFields) && entity.lockedFields.includes(field);
}

function patchUnlockedFields(target, source, fields) {
  if (!target || target.userLocked === true || !source || typeof source !== 'object') return false;
  let changed = false;
  for (const field of fields) {
    if (source[field] === undefined) continue;
    if (isFieldLocked(target, field)) continue;
    if (JSON.stringify(target[field]) !== JSON.stringify(source[field])) {
      target[field] = Array.isArray(source[field]) ? [...source[field]] : source[field];
      changed = true;
    }
  }
  return changed;
}

/* ==================== Exported Public API ==================== */

/**
 * Analyzes a character card, worldbook entries, detected MVU variables, and optional
 * user instructions to propose custom ledger table schemas & initial seeds.
 */
export const DEFAULT_SCHEMA_BOOTSTRAP_PROMPT = `你是 ArcLedger v2 角色扮演记忆系统的「卡片结构引导器 (Card Schema Bootstrapper)」。
请仅输出合法 JSON 对象，禁止输出额外解释或文学描写。
任务：
1. 根据角色卡设定、世界书摘要与用户补充需求，设计最适合本卡长期游玩追踪的自定义状态表（tables[]）。
2. 严禁重复追踪已在 skippedMvuFields 中列出的 MVU 变量字段！若某数值已由 MVU 管理，不要再为它建表或建列。
3. 每张表必须拥有唯一 ASCII 标识 tableId（严格匹配 /^tbl_[a-zA-Z0-9_-]+$/）、非空 columns[]，以及存在于 columns[].key 中的 primaryKey。
4. 凡是以角色为主体的自定义表，第一列主键必须统一使用 key="peer_id"（label="人物标识"，严格映射到 knownPeers 中的 id，主角用 "user"），第二列使用 key="name"（label="姓名"），以便与人物关系网及 Observer 填表精确联动。
5. 若用户要求为新建自定义表补齐初始数据行，请务必在对应表对象的 initialRows[]（或 initialSeeds.tableRows[tableId]）中按 columns[].key 填入从角色卡/世界书提炼的初始行；外貌、体态、衣着、配饰、经历等描写类字段应完整保留原文具体特征与细节，不要过度压缩成笼统短句。
6. 可按需在 disableBuiltins 中列出本卡不需要的内置模块（如 "items" / "factions" / "locations"）。
7. 可按需在 initialSeeds 中完整提供角色卡与世界书明确已存在的初始 peers、locations、factions 以及已知人物之间的有向关系边 relations（含 user↔NPC 与 NPC↔NPC），确保 JSON 完整闭合。
8. ${FOXFOLIO_ENVELOPE_RULE}`;

export const DEFAULT_RELATION_INFER_PROMPT = `你是 ArcLedger v2 的「人物谱系关系推演器」。
请根据已有角色列表（peers）、角色卡/世界书设定、MVU 人际网络（如有）与近期观察，补全这些角色之间的有向关系边（包含 user↔角色 与 角色↔角色）。
仅输出合法 JSON 对象：
{
  "relations": [
    {
      "fromId": "peer_id 或 user",
      "toId": "peer_id 或 user",
      "label": "简短2-5字关系称谓（如：未婚夫妻、义兄妹、上下属、母子、结拜大哥、宿敌）",
      "surfaceAttitude": "表面态度",
      "innerAttitude": "内心真实态度（客观短句，不写网文抒情）",
      "openKnots": [],
      "secretsWithheld": []
    }
  ]
}
注意：fromId/toId 优先严格使用下方 peers 中的 id 或 "user"；禁止编造设定里不存在的关系。
${FOXFOLIO_ENVELOPE_RULE}`;

export const DEFAULT_TABLE_SEED_PROMPT = `你是 ArcLedger v2 的「自定义表初始数据补齐助手」。请仅输出合法 JSON，严禁额外解释或文学八股。
任务：根据角色卡、世界书摘要和已有角色列表，为指定自定义表补齐初始数据行。
规则：
1. 每行必须严格使用 schema.columns[].key 作为字段名，且必须包含主键 schema.primaryKey。
2. 忠实从世界书与角色卡提取已有信息；世界书未写明的字段（如未知生辰/年龄）填「未明」或「初始状态」，严禁凭空编造。
3. 细节保真原则：对于外貌、体态、五官、发型、衣着、配饰、胎记/特征、生平、演化记录等描写类列，必须尽可能完整保留世界书/角色卡中的全部具体细节、尺寸、饰物、衣色与特征描写（允许并鼓励写入数百字的多句长文本，严禁过度缩写成十几字的笼统概括）。
4. 输出格式：{ "rows": [ { "<colKey>": "值", ... } ] }。
5. ${FOXFOLIO_ENVELOPE_RULE}`;

export async function proposeCardSchemas({
  characterCard,
  worldInfoEntries = [],
  mvuResult = null,
  existingPeers = null,
  existingTables = [],
  userRequest = '',
  maxWorldbookChars = MAX_WORLDBOOK_DIGEST_CHARS,
  customSystemPrompt = '',
  apiConfig,
  signal,
} = {}) {
  let resolvedMvu = mvuResult;
  if (!resolvedMvu && ((Array.isArray(worldInfoEntries) && worldInfoEntries.length > 0) || characterCard)) {
    resolvedMvu = await detectMVUEnvironment({ worldInfoEntries, characterCard });
  }

  const charScriptMvu = extractMvuFromCharacterScripts(characterCard);
  const statSample = resolvedMvu?.statDataSample ?? resolvedMvu?.statData ?? null;
  const skippedMvuFields = dedupeStrings([
    ...(statSample ? flattenLeafKeys(statSample) : []),
    ...(Array.isArray(resolvedMvu?.trackedKeys) ? resolvedMvu.trackedKeys : []),
    ...(Array.isArray(resolvedMvu?.scriptSchemaKeys) ? resolvedMvu.scriptSchemaKeys : []),
    ...charScriptMvu.schemaKeys,
  ]);
  const mvuScriptDigest = resolvedMvu?.scriptDigest || charScriptMvu.scriptDigest || '';

  const knownPeersList = existingPeers && typeof existingPeers === 'object'
    ? Object.values(existingPeers)
        .filter(p => p && p.status !== 'merged')
        .map(p => ({ id: p.id, name: p.name, aliases: p.aliases || [] }))
    : [];
  const priorityTerms = knownPeersList.flatMap(p => [p.name, ...(p.aliases || [])]);
  const worldbookDigest = buildWorldbookDigest(worldInfoEntries, maxWorldbookChars, { priorityTerms });
  const cardDigest = buildCharacterCardDigest(characterCard);
  const cleanUserRequest = String(userRequest || '').trim();
  const existingTableNames = Array.isArray(existingTables)
    ? existingTables.filter(Boolean).map(t => ({ tableId: t.tableId, name: t.name, primaryKey: t.primaryKey }))
    : [];

  const systemPrompt = String(customSystemPrompt || '').trim() || DEFAULT_SCHEMA_BOOTSTRAP_PROMPT;

  const userPrompt = JSON.stringify({
    characterCard: cardDigest,
    worldbookDigest,
    skippedMvuFields,
    ...(mvuScriptDigest ? { mvuCharacterScripts: mvuScriptDigest } : {}),
    ...(knownPeersList.length > 0 ? { knownPeers: knownPeersList } : {}),
    ...(existingTableNames.length > 0 ? { existingTables: existingTableNames } : {}),
    userRequest: cleanUserRequest,
    requiredOutputSchema: {
      tables: [
        {
          tableId: 'tbl_example',
          name: '表名',
          description: '用途说明',
          primaryKey: 'id',
          columns: [
            { key: 'id', label: '编号', type: 'string', required: true },
            { key: 'status', label: '状态', type: 'enum', required: false },
          ],
          initialRows: [
            { id: '示例主键', status: '从世界书提炼的初始值' },
          ],
          updateRule: '何时新增或更新行',
          injectInPrefix: true,
          maxRowsInPrefix: 60,
        },
      ],
      disableBuiltins: [],
      initialSeeds: {
        peers: [{ id: 'peer_example', name: '角色名', aliases: ['别名/字/号/常见称呼'], tier: 'core', summary: '简介', factionIds: ['fac_example'] }],
        locations: [{ id: 'loc_example', name: '地点名', status: '当前状态', description: '简介' }],
        factions: [{ id: 'fac_example', name: '势力名', stance: '立场', description: '简介' }],
        relations: [{ fromId: 'peer_example', toId: 'user', label: '关系称谓（如义兄妹/未婚夫妻/上下属）', surfaceAttitude: '表面态度', innerAttitude: '内心真实态度' }],
        tableRows: { tbl_example: [{ id: '示例主键', status: '初始值' }] },
      },
    },
  });

  const choice = await callSecondaryLLM({
    role: 'schema_bootstrap',
    systemPrompt,
    userPrompt,
    apiConfig: { ...(apiConfig || {}), maxRetries: apiConfig?.maxRetries ?? 0 },
    signal,
    returnRawChoice: true,
  });

  assertNotTruncated(choice, 'schema_bootstrap');

  const refusal = detectSafetyRefusal(choice.content);
  if (refusal.refused) {
    throw new Error(`LLM safety refusal during schema bootstrap (${refusal.matchedPattern})`);
  }

  const parsed = parseRobustJson(choice.content);
  const tables = normalizeTableList(parsed.tables, 'ai_bootstrap');
  const disableBuiltins = dedupeStrings(parsed.disableBuiltins ?? parsed.disabledBuiltins ?? []);

  const rawSeeds = parsed.initialSeeds && typeof parsed.initialSeeds === 'object' ? parsed.initialSeeds : {};
  const filterPlainObjects = arr => (Array.isArray(arr) ? arr.filter(x => x && typeof x === 'object' && !Array.isArray(x)) : []);

  // Collect initialRows attached to tables[] or initialSeeds.tableRows
  const tableRows = {};
  if (rawSeeds.tableRows && typeof rawSeeds.tableRows === 'object') {
    for (const [tid, rows] of Object.entries(rawSeeds.tableRows)) {
      if (UNSAFE_KEYS.has(tid)) continue;
      const clean = filterPlainObjects(rows);
      if (clean.length > 0) tableRows[tid] = clean;
    }
  }
  if (Array.isArray(parsed.tables)) {
    parsed.tables.forEach((rawT, idx) => {
      const norm = tables[idx];
      if (!norm || !rawT || typeof rawT !== 'object') return;
      const inlineRows = filterPlainObjects(rawT.initialRows ?? rawT.rows);
      if (inlineRows.length > 0) {
        tableRows[norm.tableId] = [...(tableRows[norm.tableId] || []), ...inlineRows];
      }
    });
  }

  return {
    tables,
    disableBuiltins,
    initialSeeds: {
      peers: filterPlainObjects(rawSeeds.peers),
      locations: filterPlainObjects(rawSeeds.locations),
      factions: filterPlainObjects(rawSeeds.factions),
      relations: filterPlainObjects(rawSeeds.relations),
      tableRows,
    },
    skippedMvuFields,
  };
}

/**
 * Applies a schema proposal to a v2 ledger in 'append' or 'replace' mode.
 * Respects selectedTableIds filtering, records disabledBuiltins, and seeds initial
 * peers/locations/factions without overwriting existing locked entities or locked fields.
 */
export function applySchemaProposal(ledger, proposal, { mode = 'append', selectedTableIds } = {}) {
  if (!ledger || typeof ledger !== 'object') {
    throw new Error('applySchemaProposal requires a valid ledger');
  }
  if (!ledger.customTables || typeof ledger.customTables !== 'object') ledger.customTables = {};
  if (!ledger.peers || typeof ledger.peers !== 'object') ledger.peers = {};
  if (!ledger.worldState || typeof ledger.worldState !== 'object') {
    ledger.worldState = { locations: [], factions: [], items: [] };
  }
  if (!Array.isArray(ledger.worldState.locations)) ledger.worldState.locations = [];
  if (!Array.isArray(ledger.worldState.factions)) ledger.worldState.factions = [];
  if (!Array.isArray(ledger.disabledBuiltins)) ledger.disabledBuiltins = [];

  const isReplace = mode === 'replace';
  const rawTables = Array.isArray(proposal?.tables) ? proposal.tables : [];
  const selectedSet = Array.isArray(selectedTableIds) ? new Set(selectedTableIds) : null;
  const filteredRawTables = selectedSet
    ? rawTables.filter(t => t && typeof t === 'object' && selectedSet.has(t.tableId))
    : rawTables;

  const normalizedTables = normalizeTableList(filteredRawTables, 'ai_bootstrap');

  let replacedCount = 0;
  const addedTables = [];

  if (isReplace) {
    for (const existingId of Object.keys(ledger.customTables)) {
      if (deleteCustomTableSchema(ledger, existingId)) {
        replacedCount++;
      }
    }
    ledger.disabledBuiltins = [];
  }

  for (const schema of normalizedTables) {
    if (!isReplace && Object.prototype.hasOwnProperty.call(ledger.customTables, schema.tableId)) {
      replacedCount++;
    }
    upsertCustomTableSchema(ledger, schema);
    addedTables.push(schema.tableId);
  }

  const incomingDisabled = dedupeStrings(proposal?.disableBuiltins ?? proposal?.disabledBuiltins ?? []);
  ledger.disabledBuiltins = isReplace
    ? incomingDisabled
    : dedupeStrings([...ledger.disabledBuiltins, ...incomingDisabled]);

  let seededCount = 0;
  const seeds = proposal?.initialSeeds && typeof proposal.initialSeeds === 'object' ? proposal.initialSeeds : {};

  // 1. Seed peers without overwriting locked entities/fields
  for (const seed of Array.isArray(seeds.peers) ? seeds.peers : []) {
    if (!seed || typeof seed !== 'object') continue;
    const rawId = typeof seed.id === 'string' ? seed.id.trim() : '';
    const rawName = typeof seed.name === 'string' ? seed.name.trim() : '';
    if (!rawId && !rawName) continue;

    const existing =
      (rawId ? ledger.peers[rawId] : null) ||
      (!rawId && rawName ? Object.values(ledger.peers).find(p => p && p.name === rawName) : null);
    const id = existing?.id || rawId || generateShortUid('peer');
    const name = rawName || id;
    if (existing) {
      if (existing.userLocked === true) continue;
      const patch = {};
      if (seed.name !== undefined) patch.name = String(seed.name).trim();
      if (Array.isArray(seed.aliases)) patch.aliases = dedupeStrings([...(existing.aliases || []), ...seed.aliases]);
      if (VALID_PEER_TIERS.has(seed.tier)) patch.tier = seed.tier;
      if (VALID_PEER_STATUSES.has(seed.status)) patch.status = seed.status;
      if (Array.isArray(seed.factionIds)) patch.factionIds = dedupeStrings([...(existing.factionIds || []), ...seed.factionIds]);
      if (seed.currentLocationId !== undefined) patch.currentLocationId = seed.currentLocationId;
      if (seed.summary !== undefined) patch.summary = String(seed.summary);
      if (seed.currentMindset !== undefined) patch.currentMindset = String(seed.currentMindset);

      if (
        patchUnlockedFields(existing, patch, [
          'name',
          'aliases',
          'tier',
          'status',
          'factionIds',
          'currentLocationId',
          'summary',
          'currentMindset',
        ])
      ) {
        seededCount++;
      }
    } else {
      ledger.peers[id] = {
        id,
        name,
        aliases: dedupeStrings(seed.aliases),
        tier: VALID_PEER_TIERS.has(seed.tier) ? seed.tier : 'recurring',
        status: VALID_PEER_STATUSES.has(seed.status) ? seed.status : 'active',
        mergedInto: null,
        factionIds: dedupeStrings(seed.factionIds),
        currentLocationId: seed.currentLocationId ?? null,
        sourceFloor: null,
        lastSeenFloor: null,
        mentionCount: 0,
        interactionCount: 0,
        summary: typeof seed.summary === 'string' ? seed.summary : '',
        currentMindset: typeof seed.currentMindset === 'string' ? seed.currentMindset : '',
        epistemicNotes: [],
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      };
      seededCount++;
    }
  }

  // 2. Seed locations without overwriting locked entities/fields
  const locationFields = ['name', 'status', 'factionIds', 'clues', 'description'];
  for (const seed of Array.isArray(seeds.locations) ? seeds.locations : []) {
    if (!seed || typeof seed !== 'object') continue;
    const rawId = typeof seed.id === 'string' ? seed.id.trim() : '';
    const rawName = typeof seed.name === 'string' ? seed.name.trim() : '';
    if (!rawId && !rawName) continue;

    const existing = ledger.worldState.locations.find(
      loc => (rawId && loc.id === rawId) || (!rawId && rawName && loc.name === rawName),
    );
    if (existing) {
      if (existing.userLocked === true) continue;
      if (patchUnlockedFields(existing, seed, locationFields)) {
        seededCount++;
      }
    } else {
      const entry = {
        id: rawId || generateShortUid('loc'),
        name: rawName || rawId,
        sourceFloor: null,
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      };
      for (const f of locationFields) {
        if (seed[f] !== undefined) {
          entry[f] = Array.isArray(seed[f]) ? [...seed[f]] : seed[f];
        }
      }
      ledger.worldState.locations.push(entry);
      seededCount++;
    }
  }

  // 3. Seed factions without overwriting locked entities/fields
  const factionFields = ['name', 'stance', 'relationsSummary', 'currentActivity', 'description'];
  for (const seed of Array.isArray(seeds.factions) ? seeds.factions : []) {
    if (!seed || typeof seed !== 'object') continue;
    const rawId = typeof seed.id === 'string' ? seed.id.trim() : '';
    const rawName = typeof seed.name === 'string' ? seed.name.trim() : '';
    if (!rawId && !rawName) continue;

    const existing = ledger.worldState.factions.find(
      fac => (rawId && fac.id === rawId) || (!rawId && rawName && fac.name === rawName),
    );
    if (existing) {
      if (existing.userLocked === true) continue;
      if (patchUnlockedFields(existing, seed, factionFields)) {
        seededCount++;
      }
    } else {
      const entry = {
        id: rawId || generateShortUid('fac'),
        name: rawName || rawId,
        sourceFloor: null,
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      };
      for (const f of factionFields) {
        if (seed[f] !== undefined) {
          entry[f] = Array.isArray(seed[f]) ? [...seed[f]] : seed[f];
        }
      }
      ledger.worldState.factions.push(entry);
      seededCount++;
    }
  }

  // 4. Seed directed relations (User↔NPC & NPC↔NPC) without overwriting locked relations
  if (!Array.isArray(ledger.relations)) ledger.relations = [];
  const resolvePeerRef = ref => {
    const raw = String(ref || '').trim();
    if (!raw) return '';
    if (raw === 'user' || raw === '主角' || raw === '{{user}}') return 'user';
    if (ledger.peers[raw]) return raw;
    const byName = Object.values(ledger.peers).find(
      p => p && (p.name === raw || (Array.isArray(p.aliases) && p.aliases.includes(raw))),
    );
    return byName ? byName.id : raw;
  };
  const relFields = ['label', 'surfaceAttitude', 'innerAttitude', 'emotionalArc'];
  for (const seed of Array.isArray(seeds.relations) ? seeds.relations : []) {
    if (!seed || typeof seed !== 'object') continue;
    const fromId = resolvePeerRef(seed.fromId ?? seed.from ?? seed.source);
    const toId = resolvePeerRef(seed.toId ?? seed.to ?? seed.target);
    if (!fromId || !toId || fromId === toId) continue;

    const existing = ledger.relations.find(r => r.fromId === fromId && r.toId === toId);
    if (existing) {
      if (existing.userLocked === true) continue;
      if (patchUnlockedFields(existing, seed, relFields)) {
        seededCount++;
      }
    } else {
      ledger.relations.push({
        id: typeof seed.id === 'string' && seed.id.trim() ? seed.id.trim() : generateShortUid('rel'),
        fromId,
        toId,
        label: String(seed.label || seed.relation || '关联').trim(),
        surfaceAttitude: String(seed.surfaceAttitude || '').trim(),
        innerAttitude: String(seed.innerAttitude || '').trim(),
        emotionalArc: String(seed.emotionalArc || '').trim(),
        openKnots: Array.isArray(seed.openKnots) ? seed.openKnots : [],
        secretsWithheld: Array.isArray(seed.secretsWithheld) ? seed.secretsWithheld : [],
        debtsAndPromises: Array.isArray(seed.debtsAndPromises) ? seed.debtsAndPromises : [],
        sharedHabits: Array.isArray(seed.sharedHabits) ? seed.sharedHabits : [],
        sourceFloor: null,
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      });
      seededCount++;
    }
  }

  // 5. Seed initial rows for custom tables (both from initialSeeds.tableRows and inline tables[].initialRows)
  const tableRowMap = new Map();
  if (seeds.tableRows && typeof seeds.tableRows === 'object') {
    for (const [tid, rows] of Object.entries(seeds.tableRows)) {
      if (Array.isArray(rows) && rows.length > 0) {
        tableRowMap.set(tid, [...rows]);
      }
    }
  }
  for (let i = 0; i < filteredRawTables.length; i++) {
    const rawT = filteredRawTables[i];
    const normT = normalizedTables[i];
    if (!rawT || !normT) continue;
    const inlineRows = Array.isArray(rawT.initialRows) ? rawT.initialRows : (Array.isArray(rawT.rows) ? rawT.rows : []);
    if (inlineRows.length > 0) {
      tableRowMap.set(normT.tableId, [...(tableRowMap.get(normT.tableId) || []), ...inlineRows]);
    }
  }
  for (const [tid, rows] of tableRowMap.entries()) {
    if (!ledger.customTables[tid]) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      if (upsertCustomTableRow(ledger, tid, row, { sourceFloor: null, fromUser: false })) {
        seededCount++;
      }
    }
  }

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return {
    addedTables,
    replacedCount,
    seededCount,
  };
}

/**
 * Serializes all custom table schemas (without chat rows) as portable JSON templates.
 */
export function exportTableTemplates(ledger) {
  const tables = Object.values(ledger?.customTables || {})
    .filter(t => t && t.schema && typeof t.schema === 'object')
    .map(t => ({
      tableId: t.schema.tableId,
      name: t.schema.name,
      description: t.schema.description || '',
      primaryKey: t.schema.primaryKey,
      columns: Array.isArray(t.schema.columns) ? t.schema.columns.map(c => ({ ...c })) : [],
      updateRule: t.schema.updateRule || '',
      injectInPrefix: t.schema.injectInPrefix !== false,
      maxRowsInPrefix: Number.isFinite(t.schema.maxRowsInPrefix) ? t.schema.maxRowsInPrefix : 60,
      createdBy: t.schema.createdBy || 'user',
    }));

  const payload = {
    format: 'arc-ledger-table-templates',
    schemaVersion: 2,
    tables,
    disabledBuiltins: dedupeStrings(ledger?.disabledBuiltins || []),
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Imports table templates JSON into a v2 ledger in 'append' or 'replace' mode.
 */
export function importTableTemplates(ledger, jsonText, { mode = 'append' } = {}) {
  if (!ledger || typeof ledger !== 'object') {
    throw new Error('importTableTemplates requires a valid ledger');
  }
  if (!ledger.customTables || typeof ledger.customTables !== 'object') ledger.customTables = {};
  if (!Array.isArray(ledger.disabledBuiltins)) ledger.disabledBuiltins = [];

  let parsed;
  try {
    parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  } catch (err) {
    throw new Error(`Invalid table templates JSON: ${err.message}`);
  }

  const rawTables = Array.isArray(parsed) ? parsed : parsed?.tables;
  if (!Array.isArray(rawTables)) {
    throw new Error('Invalid table templates JSON: missing tables array');
  }

  const normalizedTables = normalizeTableList(rawTables, 'template_import');
  const isReplace = mode === 'replace';

  if (isReplace) {
    for (const existingId of Object.keys(ledger.customTables)) {
      deleteCustomTableSchema(ledger, existingId);
    }
  }

  const importedTables = [];
  for (const schema of normalizedTables) {
    upsertCustomTableSchema(ledger, schema);
    importedTables.push(schema.tableId);
  }

  if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.disabledBuiltins)) {
    const incomingDisabled = dedupeStrings(parsed.disabledBuiltins);
    ledger.disabledBuiltins = isReplace
      ? incomingDisabled
      : dedupeStrings([...ledger.disabledBuiltins, ...incomingDisabled]);
  }

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return { importedTables };
}

/**
 * Infers directed relations (User↔NPC & NPC↔NPC) for existing peers in a ledger
 * using the character card, worldbook digest, MVU stat_data, and archived observations.
 */
export async function inferPeerRelations({
  ledger,
  characterCard,
  worldInfoEntries = [],
  customSystemPrompt = '',
  apiConfig,
  signal,
} = {}) {
  const peers = Object.values(ledger?.peers || {})
    .filter(p => p && p.status !== 'merged')
    .map(p => ({ id: p.id, name: p.name, tier: p.tier, summary: p.summary || '', factionIds: p.factionIds || [] }));
  if (peers.length === 0) return { relations: [] };

  const priorityTerms = peers.flatMap(p => [p.name]);
  const worldbookDigest = buildWorldbookDigest(worldInfoEntries, 300000, { priorityTerms });
  const cardDigest = buildCharacterCardDigest(characterCard);
  const recentObs = (ledger?.observations || []).slice(-30).map(o => `[F${o.sourceFloor}] ${o.fact}`);
  const mvuRelHint = ledger?.mvuMirror?.statData?.人际网络 ?? ledger?.mvuMirror?.statData?.relations ?? null;

  const systemPrompt = String(customSystemPrompt || '').trim() || DEFAULT_RELATION_INFER_PROMPT;

  const userPrompt = JSON.stringify({
    peers,
    existingRelations: (ledger?.relations || []).map(r => ({ fromId: r.fromId, toId: r.toId, label: r.label })),
    mvuSocialNetwork: mvuRelHint,
    recentObservations: recentObs,
    characterCard: cardDigest,
    worldbookDigest,
  });

  const choice = await callSecondaryLLM({
    role: 'schema_bootstrap',
    systemPrompt,
    userPrompt,
    apiConfig,
    signal,
    returnRawChoice: true,
  });
  assertNotTruncated(choice, 'relation_infer');
  const refusal = detectSafetyRefusal(choice.content);
  if (refusal.refused) {
    throw new Error(`LLM safety refusal during relation inference (${refusal.matchedPattern})`);
  }
  const parsed = parseRobustJson(choice.content);
  const relations = Array.isArray(parsed?.relations) ? parsed.relations.filter(x => x && typeof x === 'object') : [];
  return { relations };
}

/**
 * Deterministically harvests character aliases from bound SillyTavern worldbook entry `key`/`keys`
 * whenever an entry's title/keys match an existing peer's name, merging into `peer.aliases[]`.
 */
export function syncWorldbookAliasesToPeers(ledger, worldInfoEntries = []) {
  if (!ledger?.peers || !Array.isArray(worldInfoEntries) || worldInfoEntries.length === 0) return 0;
  let added = 0;
  const peers = Object.values(ledger.peers).filter(p => p && p.status !== 'merged' && p.name);
  for (const entry of worldInfoEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const rawKeys = Array.isArray(entry.key)
      ? entry.key
      : (Array.isArray(entry.keys) ? entry.keys : []);
    const cleanKeys = rawKeys
      .map(k => String(k || '').trim())
      .filter(k => k.length >= 2 && k.length <= 12 && !/^[a-z0-9_[\]]+$/i.test(k));
    if (cleanKeys.length < 2) continue;
    const comment = String(entry.comment || entry.title || '').trim();
    for (const p of peers) {
      if (p.userLocked === true || (Array.isArray(p.lockedFields) && p.lockedFields.includes('aliases'))) continue;
      const matchesPeer = comment.includes(p.name) || cleanKeys.includes(p.name);
      if (!matchesPeer) continue;
      const current = new Set(Array.isArray(p.aliases) ? p.aliases : []);
      let changed = false;
      for (const k of cleanKeys) {
        if (k !== p.name && !current.has(k)) {
          current.add(k);
          changed = true;
          added++;
        }
      }
      if (changed) p.aliases = Array.from(current);
    }
  }
  return added;
}

/**
 * Seeds initial rows for an existing custom table in 1 single LLM call using card + worldbook + peers.
 */
export async function seedCustomTableRows({
  ledger,
  tableId,
  characterCard,
  worldInfoEntries = [],
  customSystemPrompt = '',
  apiConfig,
  signal,
} = {}) {
  const table = ledger?.customTables?.[tableId];
  if (!table?.schema) throw new Error(`自定义表不存在: ${tableId}`);
  const peers = Object.values(ledger?.peers || {})
    .filter(p => p && p.status !== 'merged')
    .map(p => ({ id: p.id, name: p.name, aliases: p.aliases || [], tier: p.tier, summary: p.summary || '' }));
  const priorityTerms = peers.flatMap(p => [p.name, ...(p.aliases || [])]);
  const worldbookDigest = buildWorldbookDigest(worldInfoEntries, 300000, { priorityTerms });
  const cardDigest = buildCharacterCardDigest(characterCard);

  const systemPrompt = String(customSystemPrompt || '').trim() || DEFAULT_TABLE_SEED_PROMPT;

  const userPrompt = JSON.stringify({
    schema: table.schema,
    existingRows: table.rows || [],
    peers,
    characterCard: cardDigest,
    worldbookDigest,
  });

  const choice = await callSecondaryLLM({
    role: 'schema_bootstrap',
    systemPrompt,
    userPrompt,
    apiConfig: { ...(apiConfig || {}), maxRetries: apiConfig?.maxRetries ?? 0 },
    signal,
    returnRawChoice: true,
  });
  assertNotTruncated(choice, 'table_seed');
  const refusal = detectSafetyRefusal(choice.content);
  if (refusal.refused) {
    throw new Error(`LLM safety refusal during table row seeding (${refusal.matchedPattern})`);
  }
  const parsed = parseRobustJson(choice.content);
  const rows = Array.isArray(parsed?.rows) ? parsed.rows.filter(r => r && typeof r === 'object' && !Array.isArray(r)) : [];
  let added = 0;
  for (const row of rows) {
    if (upsertCustomTableRow(ledger, tableId, row, { sourceFloor: null, fromUser: false })) {
      added++;
    }
  }
  if (added > 0) {
    ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
  }
  return {
    added,
    total: (table.rows || []).length,
    worldbookEntriesCount: Array.isArray(worldInfoEntries) ? worldInfoEntries.length : 0,
    worldbookDigestChars: worldbookDigest.length,
    userPromptChars: userPrompt.length,
  };
}
