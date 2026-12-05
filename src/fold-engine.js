/**
 * Derived State Fold Engine (v5.2)
 * Core principle:
 *   Current State = fold(visibleChatPath, ledgerStore.ops) ⊕ maintenanceOps ⊕ userOverrides ⊕ liveMvuSync
 * Deleting middle messages, swiping alternate branches, or undoing turns requires ZERO sync code.
 */

import { ensureBranchKey, isOpInvalidatedByEdit, generateShortUid } from './message-key.js';

/**
 * Collects every event/thread id ever issued in this store (all branches, including orphans).
 */
export function collectIssuedIds(store) {
  const ids = new Set();
  const take = op => {
    for (const e of op?.new_events || []) if (e?.id) ids.add(String(e.id));
    for (const t of op?.new_threads || []) if (t?.id) ids.add(String(t.id));
  };
  take(store?.bootstrapOp);
  for (const op of Object.values(store?.ops || {})) take(op);
  for (const op of store?.maintenanceOps || []) take(op);
  for (const e of store?.overrides?.manualEvents || []) if (e?.id) ids.add(String(e.id));
  for (const t of store?.overrides?.manualThreads || []) if (t?.id) ids.add(String(t.id));
  return ids;
}

/**
 * Rewrites ids of newly created events/threads inside an op so they never collide with `takenIds`
 * (or with each other), and rewrites all intra-op references accordingly. Mutates and returns op.
 */
export function remapOpIdsForUniqueness(op, takenIds = new Set()) {
  if (!op || typeof op !== 'object') return op;
  const taken = new Set(takenIds);
  const evMap = new Map();
  const thMap = new Map();

  const uniq = (rawId, prefix) => {
    let id = String(rawId);
    if (!taken.has(id)) return id;
    do {
      id = `${prefix}_${generateShortUid('r').split('_').slice(-1)[0]}`;
    } while (taken.has(id));
    return id;
  };

  for (const e of op.new_events || []) {
    if (!e?.id) continue;
    const raw = String(e.id);
    const fid = uniq(raw, raw.startsWith('evt') ? raw : `evt_${raw}`);
    if (!evMap.has(raw)) evMap.set(raw, fid);
    e.id = fid;
    taken.add(fid);
  }
  for (const t of op.new_threads || []) {
    if (!t?.id) continue;
    const raw = String(t.id);
    const fid = uniq(raw, raw.startsWith('th') ? raw : `th_${raw}`);
    if (!thMap.has(raw)) thMap.set(raw, fid);
    t.id = fid;
    taken.add(fid);
  }

  const RE = id => (id != null && evMap.has(String(id)) ? evMap.get(String(id)) : id);
  const RT = id => (id != null && thMap.has(String(id)) ? thMap.get(String(id)) : id);

  for (const c of op.characters || []) {
    if (c?.new_stage) c.new_stage.from_event = RE(c.new_stage.from_event);
    for (const h of c?.habits || []) h.evidence_event_id = RE(h.evidence_event_id);
    for (const s of c?.stages || []) s.from_event = RE(s.from_event);
  }
  for (const t of op.new_threads || []) t.opened_by = RE(t.opened_by);
  for (const u of op.thread_updates || []) {
    u.id = RT(u.id);
    u.resolved_by_event_id = RE(u.resolved_by_event_id);
  }
  for (const s of op.supersede_proposals || []) s.new_event_id = RE(s.new_event_id);
  for (const ep of op.new_epochs || []) {
    ep.from_event = RE(ep.from_event);
    ep.to_event = RE(ep.to_event);
  }
  return op;
}

function hasVerifiedQuote(evt) {
  return Array.isArray(evt?.quotes) && evt.quotes.some(q => q?.verified);
}
import { extractStatDataFromMessage, formatMvuCellValue, resolveJsonPath } from './mvu-bridge.js';

export const DEFAULT_EVENT_CATEGORIES = [
  '情感互动',
  '主线转折',
  '约定契约',
  '秘密身世',
  '生活点滴',
  '冲突变故',
];

export const PRESET_TABLE_TEMPLATES = {
  romance: {
    id: 'romance',
    name: '细腻情感模板',
    columns: [
      { key: 'subject', label: '维度/对象' },
      { key: 'status', label: '当前状态' },
      { key: 'detail', label: '细节与备注' },
    ],
    defaultRows: [
      { id: 'row_time', cells: { subject: '时间与氛围', status: '初遇开篇', detail: '' } },
      { id: 'row_location', cells: { subject: '当前场景', status: '未知', detail: '' } },
      { id: 'row_attire', cells: { subject: '穿着与体征', status: '常态', detail: '' } },
      { id: 'row_keepsake', cells: { subject: '随身信物/纪念物', status: '无', detail: '' } },
    ],
  },
  general: {
    id: 'general',
    name: '通用剧情模板',
    columns: [
      { key: 'subject', label: '条目类别' },
      { key: 'status', label: '当前真值' },
      { key: 'detail', label: '补充说明' },
    ],
    defaultRows: [
      { id: 'row_spacetime', cells: { subject: '时间与地点', status: '开局阶段', detail: '' } },
      { id: 'row_condition', cells: { subject: '双方客观状况', status: '正常', detail: '' } },
      { id: 'row_items', cells: { subject: '关键持有物/线索', status: '无', detail: '' } },
      { id: 'row_world', cells: { subject: '不可逆世界事实', status: '无', detail: '' } },
    ],
  },
  rpg: {
    id: 'rpg',
    name: '奇幻跑团/模拟模板',
    columns: [
      { key: 'subject', label: '追踪项' },
      { key: 'status', label: '当前数值/状态' },
      { key: 'detail', label: '效果或来源' },
    ],
    defaultRows: [
      { id: 'row_zone', cells: { subject: '时间地点与局势', status: '起始区域', detail: '' } },
      { id: 'row_vitals', cells: { subject: '境界/生命/体力', status: '满状态', detail: '' } },
      { id: 'row_loot', cells: { subject: '装备与资源', status: '基础随身物', detail: '' } },
      { id: 'row_faction', cells: { subject: '阵营声望/悬赏', status: '中立', detail: '' } },
    ],
  },
};

export function createEmptyLedgerStore(templateId = 'romance') {
  const tpl = PRESET_TABLE_TEMPLATES[templateId] || PRESET_TABLE_TEMPLATES.romance;
  return {
    schemaVersion: '5.2',
    bootstrapped: false,
    bootstrapOp: null,
    categories: [...DEFAULT_EVENT_CATEGORIES],
    ops: {}, // keyed by branchUid
    maintenanceOps: [], // append-only maintenance records (reversible by batchId)
    recallStats: {}, // eventId -> times selected by Retriever
    habitLastFired: {}, // habitId -> floor number where it was last injected
    lastMaintenanceFloor: 0,
    stateTableSchema: {
      templateId: tpl.id,
      name: tpl.name,
      columns: structuredClone(tpl.columns),
      mvuBind: {}, // rowId.colKey -> jsonPath
      characterInSceneBind: {}, // charId -> jsonPath
    },
    overrides: {
      events: {}, // eventId -> partial override or { _deleted: true }
      manualEvents: [], // manually created events by user
      threads: {}, // threadId -> partial override or { _deleted: true }
      manualThreads: [], // manually planted hooks by user
      characters: {}, // charId -> partial override or { _deleted: true }
      manualCharacters: [],
      tableRows: null, // if non-null, user-customized base rows
      lockedCells: {}, // `${rowId}.${colKey}` -> locked string value (P0 sovereignty)
      lockedEventIds: {}, // eventId -> true
      pinnedEventIds: {}, // eventId -> boolean
      previewLock: {
        locked: false,
        staticText: '',
        dynamicText: '',
      },
    },
  };
}

/**
 * Extracts the active visible message path from SillyTavern's chat array.
 */
export function buildVisiblePath(chat = []) {
  const path = [];
  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || msg.is_system) continue;
    const keyInfo = ensureBranchKey(msg);
    const mvuStatData = extractStatDataFromMessage(msg, keyInfo.swipeId);
    path.push({
      floor: i,
      branchUid: keyInfo.branchUid,
      swipeId: keyInfo.swipeId,
      speaker: keyInfo.speaker,
      isUser: keyInfo.isUser,
      cleanText: keyInfo.cleanText,
      rawText: keyInfo.rawText,
      contentHash: keyInfo.contentHash,
      mvuStatData,
    });
  }
  return path;
}

function canonicalizeCharId(rawNameOrId, charactersMap, aliasLookup) {
  if (!rawNameOrId) return null;
  const key = String(rawNameOrId).trim();
  if (!key) return null;
  if (charactersMap.has(key)) return key;
  const lower = key.toLowerCase();
  if (aliasLookup.has(lower)) return aliasLookup.get(lower);
  return null;
}

function registerCharacterAliases(charObj, aliasLookup) {
  aliasLookup.set(charObj.id.toLowerCase(), charObj.id);
  aliasLookup.set(charObj.name.toLowerCase(), charObj.id);
  for (const al of charObj.aliases || []) {
    if (al) aliasLookup.set(String(al).trim().toLowerCase(), charObj.id);
  }
}

/**
 * Folds the entire current memory state deterministically along the visible chat path.
 */
export function foldState(visiblePath, store, options = {}) {
  const editThreshold = options.editThreshold ?? 0.15;
  const threadDormantGap = options.threadDormantGap ?? 45;
  const maxAutoPinned = options.maxAutoPinned ?? 5;
  const maxSharedDynamics = options.maxSharedDynamics ?? 8;

  const eventsMap = new Map();
  const threadsMap = new Map();
  const charactersMap = new Map();
  const aliasLookup = new Map();
  const epochs = [];

  const tpl = PRESET_TABLE_TEMPLATES[store.stateTableSchema?.templateId] || PRESET_TABLE_TEMPLATES.romance;
  const baseRows = structuredClone(store.overrides?.tableRows || tpl.defaultRows);
  const rowsMap = new Map(baseRows.map(r => [r.id, r]));

  const unextractedItems = [];
  const invalidatedItems = [];
  const activeBranchUids = new Set(visiblePath.map(p => p.branchUid));

  const ensureCharacter = (rawChar) => {
    if (!rawChar) return null;
    const name = String(rawChar.name || rawChar.id || '').trim();
    if (!name) return null;
    const existingId =
      canonicalizeCharId(rawChar.id, charactersMap, aliasLookup) ||
      canonicalizeCharId(name, charactersMap, aliasLookup);

    if (existingId) {
      const ch = charactersMap.get(existingId);
      if (Array.isArray(rawChar.aliases)) {
        for (const a of rawChar.aliases) {
          if (a && a !== ch.name && !ch.aliases.includes(a)) ch.aliases.push(a);
        }
      }
      if (rawChar.in_scene !== undefined) ch.in_scene = Boolean(rawChar.in_scene);
      registerCharacterAliases(ch, aliasLookup);
      return ch;
    }

    const id = rawChar.id || `char_${charactersMap.size + 1}_${name}`;
    const created = {
      id,
      name,
      aliases: Array.isArray(rawChar.aliases) ? [...new Set(rawChar.aliases.filter(Boolean))] : [],
      in_scene: rawChar.in_scene !== undefined ? Boolean(rawChar.in_scene) : true,
      stages: [],
      mask: rawChar.mask || '',
      desire: rawChar.desire || '',
      address_terms: Array.isArray(rawChar.address_terms) ? [...rawChar.address_terms] : [],
      shared_dynamics: Array.isArray(rawChar.shared_dynamics) ? [...rawChar.shared_dynamics] : [],
      habits: [],
    };
    if (Array.isArray(rawChar.stages)) {
      created.stages.push(...structuredClone(rawChar.stages));
    }
    charactersMap.set(id, created);
    registerCharacterAliases(created, aliasLookup);
    return created;
  };

  const applySingleOp = (op, floorHint, branchUid) => {
    if (!op || typeof op !== 'object') return;

    // 0. Fold-level id collision guard (defense in depth): a new event/thread whose id already exists
    //    from a DIFFERENT op is renamed deterministically instead of silently overwriting older memory.
    const anchorKey = branchUid || 'bootstrap';
    const anchorTag = String(anchorKey).slice(-6);
    const localEvtMap = new Map();
    const localThMap = new Map();
    const evtIdByIndex = [];
    const thIdByIndex = [];
    const seenEvt = new Set();
    const seenTh = new Set();

    (op.new_events || []).forEach((rawEvt, i) => {
      if (!rawEvt?.id) return;
      const raw = String(rawEvt.id);
      let fid = raw;
      const clash = (eventsMap.has(fid) && eventsMap.get(fid).anchor !== anchorKey) || seenEvt.has(fid);
      if (clash) {
        fid = `${raw}@${anchorTag}`;
        let n = 2;
        while (eventsMap.has(fid) || seenEvt.has(fid)) fid = `${raw}@${anchorTag}_${n++}`;
      }
      seenEvt.add(fid);
      evtIdByIndex[i] = fid;
      if (!localEvtMap.has(raw)) localEvtMap.set(raw, fid);
    });
    (op.new_threads || []).forEach((rawTh, i) => {
      if (!rawTh?.id) return;
      const raw = String(rawTh.id);
      let fid = raw;
      const clash = (threadsMap.has(fid) && threadsMap.get(fid).anchor !== anchorKey) || seenTh.has(fid);
      if (clash) {
        fid = `${raw}@${anchorTag}`;
        let n = 2;
        while (threadsMap.has(fid) || seenTh.has(fid)) fid = `${raw}@${anchorTag}_${n++}`;
      }
      seenTh.add(fid);
      thIdByIndex[i] = fid;
      if (!localThMap.has(raw)) localThMap.set(raw, fid);
    });
    const RE = id => (id != null && localEvtMap.has(String(id)) ? localEvtMap.get(String(id)) : id);
    const RT = id => (id != null && localThMap.has(String(id)) ? localThMap.get(String(id)) : id);

    // 1. Characters initialization / updates
    for (const cDelta of op.characters || []) {
      const ch = ensureCharacter(cDelta);
      if (!ch) continue;
      if (cDelta.mask !== undefined && cDelta.mask !== '') ch.mask = cDelta.mask;
      if (cDelta.desire !== undefined && cDelta.desire !== '') ch.desire = cDelta.desire;
      if (cDelta.in_scene !== undefined) ch.in_scene = Boolean(cDelta.in_scene);

      if (cDelta.new_stage && cDelta.new_stage.label) {
        const lastStage = ch.stages[ch.stages.length - 1];
        if (!lastStage || lastStage.label !== cDelta.new_stage.label) {
          ch.stages.push({
            label: cDelta.new_stage.label,
            from_event: RE(cDelta.new_stage.from_event) || null,
            floor_hint: floorHint,
            summary: cDelta.new_stage.summary || '',
          });
        }
      }

      for (const term of cDelta.address_terms || []) {
        if (term && !ch.address_terms.includes(term)) {
          ch.address_terms.push(term);
        }
      }

      for (const dyn of cDelta.shared_dynamics || []) {
        if (dyn && !ch.shared_dynamics.includes(dyn)) {
          ch.shared_dynamics.push(dyn);
          if (ch.shared_dynamics.length > maxSharedDynamics) {
            ch.shared_dynamics.shift();
          }
        }
      }

      for (const hDelta of cDelta.habits || []) {
        if (!hDelta?.stimulus || !hDelta?.behavior) continue;
        const existingHabit = ch.habits.find(
          h => h.id === hDelta.id || (h.stimulus === hDelta.stimulus && h.behavior === hDelta.behavior),
        );
        const incomingEvIds = [
          ...(Array.isArray(hDelta.evidence) ? hDelta.evidence.map(x => RE(x)).filter(Boolean) : []),
          ...(hDelta.evidence_event_id ? [RE(hDelta.evidence_event_id)] : []),
        ];
        if (existingHabit) {
          for (const eid of incomingEvIds) {
            if (!existingHabit.evidence.includes(eid)) existingHabit.evidence.push(eid);
          }
        } else {
          ch.habits.push({
            id: hDelta.id || `hab_${ch.id}_${ch.habits.length + 1}`,
            stimulus: hDelta.stimulus,
            behavior: hDelta.behavior,
            evidence: [...new Set(incomingEvIds)],
            cooldown: hDelta.cooldown ?? 6,
          });
        }
      }
    }

    // 2. New Events
    (op.new_events || []).forEach((rawEvt, idx) => {
      if (!rawEvt?.id || !rawEvt?.summary) return;
      const fid = evtIdByIndex[idx] || String(rawEvt.id);
      if (store.overrides?.lockedEventIds?.[fid] && eventsMap.has(fid)) return;

      eventsMap.set(fid, {
        id: fid,
        category: rawEvt.category || '生活点滴',
        anchor: anchorKey,
        floor_hint: floorHint ?? rawEvt.floor_hint ?? 0,
        when: rawEvt.when || '',
        where: rawEvt.where || '',
        actors: Array.isArray(rawEvt.actors) ? [...rawEvt.actors] : [],
        known_by: Array.isArray(rawEvt.known_by)
          ? [...rawEvt.known_by]
          : Array.isArray(rawEvt.actors)
            ? [...rawEvt.actors]
            : [],
        summary: String(rawEvt.summary).slice(0, 140),
        quotes: Array.isArray(rawEvt.quotes) ? rawEvt.quotes.filter(q => q?.verified) : [],
        cues: {
          entities: Array.isArray(rawEvt.cues?.entities) ? [...rawEvt.cues.entities] : [],
          motifs: Array.isArray(rawEvt.cues?.motifs) ? [...rawEvt.cues.motifs] : [],
        },
        importance: Math.max(1, Math.min(5, Number(rawEvt.importance ?? 3) || 3)),
        pinned: Boolean(rawEvt.pinned),
        from_bootstrap: Boolean(rawEvt.from_bootstrap) || anchorKey === 'bootstrap',
        certainty: rawEvt.certainty === 'uncertain' ? 'uncertain' : 'confirmed',
        superseded_by: null,
        follow_ups: [],
      });
    });

    // 3. Evidence-adjudicated conflict resolution (v0.5.3 anti-poisoning rule)
    //    strong  = new event has a verified quote AND is not older than the old one  -> supersede old
    //    weak new vs evidenced old (verified quote / pinned / bootstrap lore)        -> only NEW is quarantined
    //    weak vs weak                                                                -> both quarantined
    for (const sup of op.supersede_proposals || []) {
      const oldEvt = eventsMap.get(sup.target_event_id);
      if (!oldEvt) continue;
      if (store.overrides?.lockedEventIds?.[oldEvt.id]) continue;
      const newEvt = eventsMap.get(RE(sup.new_event_id));
      if (newEvt === oldEvt) continue;

      const strong = newEvt && hasVerifiedQuote(newEvt) && (newEvt.floor_hint ?? 0) >= (oldEvt.floor_hint ?? 0);
      const oldEvidenced = hasVerifiedQuote(oldEvt) || oldEvt.pinned || oldEvt.from_bootstrap;

      if (strong) {
        oldEvt.superseded_by = newEvt.id;
        oldEvt.follow_ups.push({ event_id: newEvt.id, note: sup.reason || '后续事实更正' });
      } else if (oldEvidenced) {
        if (newEvt) newEvt.certainty = 'uncertain';
      } else {
        oldEvt.certainty = 'uncertain';
        if (newEvt) newEvt.certainty = 'uncertain';
      }
    }

    // 3b. Duplicate merges (emitted by Maintenance): drop -> superseded_by keep, quotes are unioned.
    for (const md of op.merge_duplicates || []) {
      const drop = eventsMap.get(md.drop);
      const keep = eventsMap.get(md.keep);
      if (!drop || !keep || drop === keep) continue;
      if (store.overrides?.lockedEventIds?.[drop.id]) continue;
      drop.superseded_by = keep.id;
      const seen = new Set((keep.quotes || []).map(q => q.text));
      for (const q of drop.quotes || []) {
        if (!seen.has(q.text)) {
          keep.quotes.push(q);
          seen.add(q.text);
        }
      }
      keep.importance = Math.max(keep.importance || 3, drop.importance || 3);
    }

    // 4. Unified Threads (Foreshadowing, Unfinished Actions, Promises, Emotional Knots)
    (op.new_threads || []).forEach((th, idx) => {
      if (!th?.id || !th?.context) return;
      const fid = thIdByIndex[idx] || String(th.id);
      threadsMap.set(fid, {
        id: fid,
        anchor: anchorKey,
        kind: th.kind || 'unfinished_action',
        owners: Array.isArray(th.owners) ? [...th.owners] : [],
        opened_by: RE(th.opened_by) || null,
        opened_floor: floorHint ?? 0,
        last_mentioned_floor: floorHint ?? 0,
        importance: Math.max(1, Math.min(5, Number(th.importance ?? 3) || 3)),
        context: th.context,
        resolve_condition: th.resolve_condition || '',
        status: th.status || 'open',
        resolved_by: null,
        resolution_note: '',
      });
    });

    for (const upd of op.thread_updates || []) {
      const target = threadsMap.get(RT(upd.id));
      if (!target) continue;
      const resolvedBy = RE(upd.resolved_by_event_id);
      target.last_mentioned_floor = floorHint ?? target.last_mentioned_floor;
      if (upd.status === 'resolved') {
        target.status = 'resolved';
        target.resolved_by = resolvedBy || null;
        target.resolution_note = upd.note || '';
        if (target.opened_by && eventsMap.has(target.opened_by) && resolvedBy) {
          eventsMap.get(target.opened_by).follow_ups.push({
            event_id: resolvedBy,
            note: upd.note || `未完事项已于 #${floorHint ?? '?'}楼 兑现闭合`,
          });
        }
      } else if (upd.status === 'dropped' || upd.status === 'dormant' || upd.status === 'open') {
        target.status = upd.status;
      }
      if (upd.context) target.context = upd.context;
      if (upd.resolve_condition) target.resolve_condition = upd.resolve_condition;
    }

    // 5. State Table cell updates (skipping MVU-bound and user-locked cells)
    for (const cellUpd of op.table_updates || []) {
      const { row_id, col_key, value, row_cells } = cellUpd;
      if (!row_id) continue;
      if (row_cells && typeof row_cells === 'object') {
        if (!rowsMap.has(row_id)) {
          rowsMap.set(row_id, { id: row_id, cells: {} });
        }
        const row = rowsMap.get(row_id);
        for (const [ck, cv] of Object.entries(row_cells)) {
          const cellKey = `${row_id}.${ck}`;
          if (store.stateTableSchema?.mvuBind?.[cellKey]) continue;
          if (store.overrides?.lockedCells?.[cellKey] !== undefined) continue;
          row.cells[ck] = String(cv ?? '');
        }
      } else if (col_key) {
        const cellKey = `${row_id}.${col_key}`;
        if (store.stateTableSchema?.mvuBind?.[cellKey]) continue;
        if (store.overrides?.lockedCells?.[cellKey] !== undefined) continue;
        if (!rowsMap.has(row_id)) {
          rowsMap.set(row_id, { id: row_id, cells: {} });
        }
        rowsMap.get(row_id).cells[col_key] = String(value ?? '');
      }
    }

    // 6. Epochs (Macro Chapter Index)
    for (const ep of op.new_epochs || []) {
      if (!ep?.title) continue;
      epochs.push({
        id: ep.id || `ep_${epochs.length + 1}`,
        from_event: RE(ep.from_event) || '',
        to_event: RE(ep.to_event) || '',
        title: ep.title,
        summary: ep.summary || '',
      });
    }

    // 7. Maintenance Alias Merges (if emitted by Maintenance Pass)
    for (const merge of op.alias_merges || []) {
      const primaryId = canonicalizeCharId(merge.primary, charactersMap, aliasLookup);
      const dupId = canonicalizeCharId(merge.duplicate, charactersMap, aliasLookup);
      if (primaryId && dupId && primaryId !== dupId) {
        const primary = charactersMap.get(primaryId);
        const dup = charactersMap.get(dupId);
        for (const nm of [dup.name, ...dup.aliases]) {
          if (nm && nm !== primary.name && !primary.aliases.includes(nm)) {
            primary.aliases.push(nm);
          }
        }
        for (const st of dup.stages) primary.stages.push(st);
        for (const dy of dup.shared_dynamics) {
          if (!primary.shared_dynamics.includes(dy) && primary.shared_dynamics.length < maxSharedDynamics) {
            primary.shared_dynamics.push(dy);
          }
        }
        for (const hb of dup.habits) primary.habits.push(hb);
        charactersMap.delete(dupId);
        registerCharacterAliases(primary, aliasLookup);
      }
    }
  };

  // Step 1: Apply Bootstrap Op if present
  if (store.bootstrapOp) {
    applySingleOp(store.bootstrapOp, 0, 'bootstrap');
  }

  // Step 2a: Edit-invalidation pre-pass. Ops archived as one batch share a group (members point to the
  // anchor via `mergedInto`); if ANY member of a batch was materially edited, the whole batch is redone,
  // so stale events extracted from the edited text cannot survive in the anchor op.
  const groupOf = uid => store.ops?.[uid]?.mergedInto || uid;
  const badGroups = new Set();
  for (const item of visiblePath) {
    const op = store.ops?.[item.branchUid];
    if (op && isOpInvalidatedByEdit(op, item.cleanText, editThreshold, item.branchUid)) {
      badGroups.add(groupOf(item.branchUid));
    }
  }

  // Step 2: Fold ops strictly along the current visible chat path
  let latestFloor = 0;
  let latestMvuStatData = options.overrideMvuStatData || null;

  for (const item of visiblePath) {
    latestFloor = item.floor;
    if (item.mvuStatData && !options.overrideMvuStatData) {
      latestMvuStatData = item.mvuStatData;
    }

    const op = store.ops?.[item.branchUid];
    if (!op) {
      if (item.floor > 0) unextractedItems.push(item);
      continue;
    }

    if (badGroups.has(groupOf(item.branchUid))) {
      invalidatedItems.push(item);
      unextractedItems.push(item);
      continue;
    }

    applySingleOp(op, item.floor, item.branchUid);
  }

  // Step 3: Apply Maintenance Ops whose anchor events still exist on the visible path
  for (const mOp of store.maintenanceOps || []) {
    if (mOp.revoked) continue;
    if (mOp.anchorBranchUid && !activeBranchUids.has(mOp.anchorBranchUid)) continue;
    applySingleOp(mOp, latestFloor, mOp.anchorBranchUid || 'maintenance');
  }

  // Step 4: Automatic Thread Aging (dormant when unmentioned for > threadDormantGap floors & low importance)
  for (const th of threadsMap.values()) {
    if (
      th.status === 'open' &&
      th.importance <= 2 &&
      latestFloor - (th.last_mentioned_floor ?? th.opened_floor ?? 0) > threadDormantGap
    ) {
      th.status = 'dormant';
    }
  }

  // Step 5: Overlay User Manual Overrides (P0 Highest Priority!)
  for (const mEvt of store.overrides?.manualEvents || []) {
    eventsMap.set(mEvt.id, structuredClone(mEvt));
  }
  for (const [eId, patch] of Object.entries(store.overrides?.events || {})) {
    if (patch?._deleted) {
      eventsMap.delete(eId);
    } else if (eventsMap.has(eId)) {
      Object.assign(eventsMap.get(eId), structuredClone(patch));
    }
  }
  for (const [eId, pinnedVal] of Object.entries(store.overrides?.pinnedEventIds || {})) {
    if (eventsMap.has(eId)) {
      eventsMap.get(eId).pinned = Boolean(pinnedVal);
    }
  }

  for (const mTh of store.overrides?.manualThreads || []) {
    threadsMap.set(mTh.id, structuredClone(mTh));
  }
  for (const [tId, patch] of Object.entries(store.overrides?.threads || {})) {
    if (patch?._deleted) {
      threadsMap.delete(tId);
    } else if (threadsMap.has(tId)) {
      Object.assign(threadsMap.get(tId), structuredClone(patch));
    }
  }

  for (const mCh of store.overrides?.manualCharacters || []) {
    charactersMap.set(mCh.id, structuredClone(mCh));
  }
  for (const [cId, patch] of Object.entries(store.overrides?.characters || {})) {
    if (patch?._deleted) {
      charactersMap.delete(cId);
    } else if (charactersMap.has(cId)) {
      Object.assign(charactersMap.get(cId), structuredClone(patch));
    }
  }

  // Apply locked table cells
  for (const [cellKey, lockedVal] of Object.entries(store.overrides?.lockedCells || {})) {
    const dotIdx = cellKey.indexOf('.');
    if (dotIdx > 0) {
      const rId = cellKey.slice(0, dotIdx);
      const cKey = cellKey.slice(dotIdx + 1);
      if (rowsMap.has(rId)) {
        rowsMap.get(rId).cells[cKey] = lockedVal;
      }
    }
  }

  // Step 6: Live Read-Only MVU Sync (0ms local mirror)
  if (latestMvuStatData) {
    for (const [cellKey, jsonPath] of Object.entries(store.stateTableSchema?.mvuBind || {})) {
      const dotIdx = cellKey.indexOf('.');
      if (dotIdx <= 0) continue;
      const rId = cellKey.slice(0, dotIdx);
      const cKey = cellKey.slice(dotIdx + 1);
      const res = resolveJsonPath(latestMvuStatData, jsonPath);
      if (res.exists) {
        if (!rowsMap.has(rId)) rowsMap.set(rId, { id: rId, cells: {} });
        rowsMap.get(rId).cells[cKey] = formatMvuCellValue(res.value);
      }
    }
    for (const [charId, inScenePath] of Object.entries(store.stateTableSchema?.characterInSceneBind || {})) {
      if (charactersMap.has(charId)) {
        const res = resolveJsonPath(latestMvuStatData, inScenePath);
        if (res.exists) {
          charactersMap.get(charId).in_scene = Boolean(res.value);
        }
      }
    }
  }

  // Step 7: Compute Auto-Pinned Milestones
  const stageAnchorEventIds = new Set();
  for (const ch of charactersMap.values()) {
    for (const st of ch.stages || []) {
      if (st.from_event) stageAnchorEventIds.add(st.from_event);
    }
  }

  const eventsList = Array.from(eventsMap.values());
  const candidatesForPin = eventsList.filter(
    e => !e.pinned && !e.superseded_by && e.certainty !== 'uncertain',
  );
  candidatesForPin.sort((a, b) => {
    const scoreA =
      (a.importance || 3) * 2 +
      (store.recallStats?.[a.id] || 0) * 1.2 +
      (stageAnchorEventIds.has(a.id) ? 3.5 : 0);
    const scoreB =
      (b.importance || 3) * 2 +
      (store.recallStats?.[b.id] || 0) * 1.2 +
      (stageAnchorEventIds.has(b.id) ? 3.5 : 0);
    return scoreB - scoreA;
  });

  const manualPinnedCount = eventsList.filter(e => e.pinned && !e.superseded_by).length;
  const autoSlots = Math.max(0, maxAutoPinned - manualPinnedCount);
  for (let i = 0; i < Math.min(autoSlots, candidatesForPin.length); i++) {
    if ((candidatesForPin[i].importance || 3) >= 4 || stageAnchorEventIds.has(candidatesForPin[i].id)) {
      candidatesForPin[i].autoPinned = true;
    }
  }

  // Canonicalize known_by names using alias map for downstream epistemic checking
  const charactersObj = {};
  for (const [id, ch] of charactersMap.entries()) {
    charactersObj[id] = ch;
  }

  return {
    latestFloor,
    events: eventsList,
    threads: Array.from(threadsMap.values()),
    characters: charactersObj,
    aliasLookup,
    epochs,
    stateTable: {
      name: store.stateTableSchema?.name || tpl.name,
      columns: structuredClone(store.stateTableSchema?.columns || tpl.columns),
      rows: Array.from(rowsMap.values()),
      mvuBind: structuredClone(store.stateTableSchema?.mvuBind || {}),
    },
    latestMvuStatData,
    unextractedItems,
    invalidatedItems,
  };
}

/**
 * Garbage collects orphan ops whose branchUids no longer appear in ANY swipe of ANY surviving message.
 * Keeps the most recent `retainBuffer` orphan ops as an undo safety net.
 */
export function gcOrphanOps(chat, store, retainBuffer = 50) {
  const allSurvivingUids = new Set(['bootstrap']);
  for (const msg of chat || []) {
    if (!msg) continue;
    const swipesCount = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    for (let s = 0; s < swipesCount; s++) {
      const uid = msg.extra?.arc_branch_uids?.[s];
      if (uid) allSurvivingUids.add(uid);
    }
  }

  const allOpEntries = Object.entries(store.ops || {});
  const orphans = allOpEntries.filter(([uid]) => !allSurvivingUids.has(uid));
  if (orphans.length <= retainBuffer) {
    return { removedCount: 0, remainingOps: allOpEntries.length };
  }

  orphans.sort((a, b) => (a[1]?.createdAt || 0) - (b[1]?.createdAt || 0));
  const toDeleteCount = orphans.length - retainBuffer;
  for (let i = 0; i < toDeleteCount; i++) {
    delete store.ops[orphans[i][0]];
  }

  return {
    removedCount: toDeleteCount,
    remainingOps: Object.keys(store.ops).length,
  };
}
