/**
 * ArcLedger v2 Auto-Managed Dynamic Worldbook Sync
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Maintains a chat-exclusive SillyTavern World Info companion book without ever
 * mutating the character card's original worldbook:
 * - 1 constant entry for World-Level Evolution (epochs, locations, factions, items,
 *   global custom tables, active threads).
 * - 1 keyword-activated entry per character (keys = name + aliases) containing:
 *   status/mindset, custom table baseline + chronological field change history,
 *   relations + full attitudeHistory timeline, and epistemically-isolated personal memories.
 */

export const ARC_WORLDBOOK_PREFIX = 'ArcLedger_动态演化_';

const ROW_META_KEYS = new Set([
  'sourceFloor',
  'updatedFloor',
  'lockedFields',
  'fieldLockFloors',
  'userLocked',
  'updatedAt',
  '_fieldBackups',
]);

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function isManagedDynamicWorldbook(bookName) {
  return typeof bookName === 'string' && bookName.startsWith(ARC_WORLDBOOK_PREFIX);
}

export function buildDynamicWorldbookName({ charName = '角色', ledgerId = '', chatId = '' } = {}) {
  const clean = s =>
    String(s || '')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 32);
  const cName = clean(charName) || '角色';
  const suffix = clean(ledgerId) || clean(chatId) || 'default';
  return `${ARC_WORLDBOOK_PREFIX}${cName}_${suffix}`;
}

function makeSTEntry({
  uid,
  comment,
  keys = [],
  content = '',
  constant = false,
  position = 4, // 4 = atDepth in SillyTavern
  depth = 2,
  order = 100,
  role = 0, // 0 = system
}) {
  return {
    uid,
    key: Array.isArray(keys) ? keys : [],
    keysecondary: [],
    comment,
    content,
    constant: Boolean(constant),
    vectorized: false,
    selective: true,
    selectiveLogic: 0,
    addMemo: true,
    order,
    position,
    disable: false,
    excludeRecursion: true,
    preventRecursion: true,
    delayUntilRecursion: false,
    probability: 100,
    useProbability: true,
    depth,
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    role,
    sticky: 0,
    cooldown: 0,
    delay: 0,
    displayIndex: uid,
  };
}

function formatFieldValue(val) {
  if (val === undefined || val === null || val === '') return '';
  if (Array.isArray(val)) return val.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join('、');
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val).trim();
}

function formatRowHistoryLines(row, colLabelMap) {
  if (!Array.isArray(row?._fieldBackups) || row._fieldBackups.length === 0) return [];
  const sorted = [...row._fieldBackups]
    .filter(b => b && Number.isFinite(b.floor))
    .sort((a, b) => a.floor - b.floor);
  const lines = [];
  for (const b of sorted) {
    const label = colLabelMap.get(b.field) || b.field;
    const prev = formatFieldValue(b.prevValue) || '(空)';
    lines.push(`  · #${b.floor}楼前 [${label}] 曾为：${prev}`);
  }
  return lines;
}

function resolveDisplayName(ledger, id, userName) {
  if (id === 'user') return userName;
  return ledger?.peers?.[id]?.name || id;
}

function isPeerBoundTable(schema) {
  if (!schema || typeof schema !== 'object') return false;
  const pk = String(schema.primaryKey || '').toLowerCase();
  if (pk === 'peer_id' || pk === 'peerid' || pk === 'character_id') return true;
  const cols = Array.isArray(schema.columns) ? schema.columns : [];
  return cols.some(c => c && (c.key === 'peer_id' || c.key === 'peerId'));
}

function formatPeerTableSection(ledger, peerId, peerName) {
  const tables = Object.values(ledger?.customTables || {});
  const blocks = [];

  for (const tbl of tables) {
    const schema = tbl?.schema;
    if (!schema || !Array.isArray(tbl.rows) || tbl.rows.length === 0) continue;
    if (!isPeerBoundTable(schema)) continue;
    const pk = schema.primaryKey || schema.columns?.[0]?.key || 'peer_id';
    const matchedRows = tbl.rows.filter(r => {
      if (!r || typeof r !== 'object') return false;
      const pkVal = String(r[pk] ?? '').trim();
      const nameVal = String(r.name ?? '').trim();
      return pkVal === peerId || (peerName && (pkVal === peerName || nameVal === peerName));
    });
    if (matchedRows.length === 0) continue;

    const cols = Array.isArray(schema.columns) ? schema.columns : [];
    const colLabelMap = new Map(cols.map(c => [c.key, c.label || c.key]));

    for (const row of matchedRows) {
      const fields = [];
      for (const col of cols) {
        if (col.key === pk || col.key === 'name' || ROW_META_KEYS.has(col.key)) continue;
        const val = formatFieldValue(row[col.key]);
        if (!val) continue;
        fields.push(`- ${col.label || col.key}：${val}`);
      }
      const hist = formatRowHistoryLines(row, colLabelMap);
      if (fields.length > 0 || hist.length > 0) {
        blocks.push([
          `【${schema.name || schema.tableId}】`,
          ...fields,
          ...(hist.length > 0 ? ['  历史变更轨迹：', ...hist] : []),
        ].join('\n'));
      }
    }
  }
  return blocks;
}

function buildPeerEntryContent(ledger, peer, userName) {
  const sections = [];
  const name = peer.name || peer.id;
  const aliases = Array.isArray(peer.aliases) && peer.aliases.length > 0 ? peer.aliases.join('、') : '';
  const facNames = (Array.isArray(peer.factionIds) ? peer.factionIds : [])
    .map(fid => (ledger.worldState?.factions || []).find(f => f.id === fid)?.name || fid)
    .filter(Boolean);
  const locName = peer.currentLocationId
    ? ((ledger.worldState?.locations || []).find(l => l.id === peer.currentLocationId)?.name || peer.currentLocationId)
    : '';

  // 1. Basic identity & current mindset
  const basicLines = [
    `<arc_character_evolution name="${escapeXmlAttr(name)}" id="${escapeXmlAttr(peer.id)}">`,
    `说明：以下为「${name}」在当前剧情中的动态演化、体态/外貌变化、关系历史与个人记忆；若与原世界书静态设定冲突，以本演化档案的最新记录为准。`,
    '',
    '【一、身份与当前状态】',
    `- 姓名：${name}${aliases ? `（别称：${aliases}）` : ''} | 层级：${peer.tier || 'recurring'} | 状态：${peer.status || 'active'}`,
  ];
  if (facNames.length > 0) basicLines.push(`- 所属势力：${facNames.join('、')}`);
  if (locName) basicLines.push(`- 当前位置：${locName}`);
  if (peer.summary) basicLines.push(`- 角色概要：${peer.summary}`);
  if (peer.currentMindset) basicLines.push(`- 当前心境：${peer.currentMindset}`);
  sections.push(basicLines.join('\n'));

  // 2. Custom tables (appearance, age, evolution, bonds, etc.) + field change history
  const tableBlocks = formatPeerTableSection(ledger, peer.id, name);
  if (tableBlocks.length > 0) {
    sections.push(`【二、体态外貌与自定义表演化】\n${tableBlocks.join('\n')}`);
  }

  // 3. Relations & full attitude history timeline
  const rels = (Array.isArray(ledger.relations) ? ledger.relations : [])
    .filter(r => r && (r.fromId === peer.id || r.toId === peer.id));
  if (rels.length > 0) {
    const relLines = ['【三、人物关系与态度演变历程】'];
    for (const r of rels) {
      const fromName = resolveDisplayName(ledger, r.fromId, userName);
      const toName = resolveDisplayName(ledger, r.toId, userName);
      relLines.push(`- ${fromName} ➔ ${toName}（${r.label || '关联'}）`);
      if (r.surfaceAttitude) relLines.push(`  · 表面态度：${r.surfaceAttitude}`);
      if (r.innerAttitude) relLines.push(`  · 内心真实态度：${r.innerAttitude}`);
      if (r.emotionalArc) relLines.push(`  · 情感脉络：${r.emotionalArc}`);
      if (Array.isArray(r.attitudeHistory) && r.attitudeHistory.length > 0) {
        const timeline = r.attitudeHistory
          .map(h => `#${h.floor ?? '?'}楼(${[h.surfaceAttitude, h.innerAttitude].filter(Boolean).join('/')})`)
          .join(' → ');
        relLines.push(`  · 历史态度演变：${timeline} → 当前(${[r.surfaceAttitude, r.innerAttitude].filter(Boolean).join('/')})`);
      }
      const openKnots = (Array.isArray(r.openKnots) ? r.openKnots : [])
        .filter(k => k && (typeof k === 'string' || k.status !== 'resolved'))
        .map(k => (typeof k === 'string' ? k : k.desc))
        .filter(Boolean);
      if (openKnots.length > 0) relLines.push(`  · 未解心结：${openKnots.join('；')}`);
      if (Array.isArray(r.secretsWithheld) && r.secretsWithheld.length > 0) {
        relLines.push(`  · 隐瞒秘密：${r.secretsWithheld.join('；')}`);
      }
      if (Array.isArray(r.debtsAndPromises) && r.debtsAndPromises.length > 0) {
        relLines.push(`  · 承诺与人情：${r.debtsAndPromises.join('；')}`);
      }
      if (Array.isArray(r.sharedHabits) && r.sharedHabits.length > 0) {
        const habits = r.sharedHabits.map(h => (typeof h === 'string' ? h : h.pattern || h.desc)).filter(Boolean);
        if (habits.length > 0) relLines.push(`  · 共同习惯：${habits.join('；')}`);
      }
    }
    sections.push(relLines.join('\n'));
  }

  // 4. Epistemically-isolated personal memories & shared experiences (chronological)
  const personalObs = (Array.isArray(ledger.observations) ? ledger.observations : [])
    .filter(o => {
      if (!o || !o.fact) return false;
      const kb = Array.isArray(o.knownBy) ? o.knownBy : [];
      return kb.includes(peer.id);
    })
    .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

  if (personalObs.length > 0) {
    const memLines = ['【四、个人记忆与共同经历（仅含该角色亲历/知晓之事）】'];
    for (const o of personalObs) {
      const floorTag = o.sourceFloor !== null && o.sourceFloor !== undefined ? `#${o.sourceFloor}楼` : '初始';
      const frameTag = o.frame && o.frame !== 'present' ? `[${o.frame}]` : '';
      const quoteStr = Array.isArray(o.verifiedQuotes) && o.verifiedQuotes.length > 0
        ? `（原话：“${o.verifiedQuotes[0].text.slice(0, 60)}”）`
        : '';
      memLines.push(`- [${floorTag}${frameTag}] ${o.fact}${quoteStr}`);
    }
    sections.push(memLines.join('\n'));
  }

  // 5. Threads known by this peer
  const peerThreads = (Array.isArray(ledger.threads) ? ledger.threads : [])
    .filter(t => {
      if (!t || !t.title) return false;
      const kb = Array.isArray(t.knownBy) ? t.knownBy : [];
      const inv = Array.isArray(t.involvedPeers) ? t.involvedPeers : [];
      return kb.includes(peer.id) || (kb.length === 0 && inv.includes(peer.id));
    });
  if (peerThreads.length > 0) {
    const thLines = ['【五、该角色知晓的伏笔与未完之事】'];
    for (const t of peerThreads) {
      thLines.push(`- [${t.status || 'open'}] ${t.title}${t.detail ? `：${t.detail}` : ''}`);
    }
    sections.push(thLines.join('\n'));
  }

  sections.push('</arc_character_evolution>');
  return sections.join('\n\n');
}

function buildWorldEvolutionContent(ledger, userName) {
  const sections = [
    '<arc_world_evolution>',
    `说明：以下为当前存档截至第 ${ledger.lastArchivedFloor ?? -1} 楼的世界整体演化、宏观篇章、势力地点变更与活跃主线伏笔（由 ArcLedger 自动维护）。`,
  ];

  // 1. Epochs
  const epochs = (Array.isArray(ledger.epochs) ? [...ledger.epochs] : [])
    .sort((a, b) => (a?.startFloor ?? 0) - (b?.startFloor ?? 0));
  if (epochs.length > 0) {
    const lines = ['【一、宏观篇章卷宗】'];
    for (const ep of epochs) {
      lines.push(`- [#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}楼] ${ep.title || '篇章'}：${ep.summary || ''}`);
      if (Array.isArray(ep.keyTurns) && ep.keyTurns.length > 0) {
        lines.push(`  · 关键转折：${ep.keyTurns.join('；')}`);
      }
      if (Array.isArray(ep.consequences) && ep.consequences.length > 0) {
        lines.push(`  · 后续影响：${ep.consequences.join('；')}`);
      }
    }
    sections.push(lines.join('\n'));
  }

  // 2. Locations / Factions / Items changes
  const ws = ledger.worldState || {};
  const worldLines = [];
  for (const loc of Array.isArray(ws.locations) ? ws.locations : []) {
    const detail = [loc.status, loc.description].filter(Boolean).join(' | ');
    worldLines.push(`- [地点:${loc.name || loc.id}] ${detail}`);
  }
  for (const fac of Array.isArray(ws.factions) ? ws.factions : []) {
    const detail = [fac.stance, fac.currentActivity, fac.description].filter(Boolean).join(' | ');
    worldLines.push(`- [势力:${fac.name || fac.id}] ${detail}`);
  }
  for (const itm of Array.isArray(ws.items) ? ws.items : []) {
    const owner = itm.owner ? `持有:${resolveDisplayName(ledger, itm.owner, userName)}` : '';
    const detail = [owner, itm.origin, itm.description].filter(Boolean).join(' | ');
    worldLines.push(`- [物品:${itm.name || itm.id}] ${detail}`);
  }
  if (worldLines.length > 0) {
    sections.push(`【二、世界格局、地点与重要物品变化】\n${worldLines.join('\n')}`);
  }

  // 3. Non-peer global custom tables (e.g. rumors, pacts, world events)
  const globalTableLines = [];
  for (const tbl of Object.values(ledger.customTables || {})) {
    const schema = tbl?.schema;
    if (!schema || isPeerBoundTable(schema) || !Array.isArray(tbl.rows) || tbl.rows.length === 0) continue;
    const cols = Array.isArray(schema.columns) ? schema.columns : [];
    const colLabelMap = new Map(cols.map(c => [c.key, c.label || c.key]));
    globalTableLines.push(`【${schema.name || schema.tableId}】`);
    for (const row of tbl.rows) {
      const pairs = cols
        .filter(c => !ROW_META_KEYS.has(c.key))
        .map(c => {
          const v = formatFieldValue(row[c.key]);
          return v ? `${c.label || c.key}:${v}` : '';
        })
        .filter(Boolean);
      if (pairs.length > 0) globalTableLines.push(`- ${pairs.join(' | ')}`);
      const hist = formatRowHistoryLines(row, colLabelMap);
      if (hist.length > 0) globalTableLines.push(...hist);
    }
  }
  if (globalTableLines.length > 0) {
    sections.push(`【三、世界全局账本与时局记录】\n${globalTableLines.join('\n')}`);
  }

  // 4. User custom table evolution (if any)
  const userTableBlocks = formatPeerTableSection(ledger, 'user', userName);
  if (userTableBlocks.length > 0) {
    sections.push(`【四、主角（${userName}）个人状态与演化】\n${userTableBlocks.join('\n')}`);
  }

  // 5. Active / resolved threads overview
  const threads = Array.isArray(ledger.threads) ? ledger.threads : [];
  if (threads.length > 0) {
    const thLines = ['【五、主线伏笔与事件线程】'];
    for (const t of threads) {
      if (!t || !t.title) continue;
      const peersTxt = (Array.isArray(t.involvedPeers) ? t.involvedPeers : [])
        .map(pid => resolveDisplayName(ledger, pid, userName))
        .join('、');
      thLines.push(`- [${t.status || 'open'}] ${t.title}${t.detail ? `：${t.detail}` : ''}${peersTxt ? `（涉及：${peersTxt}）` : ''}`);
    }
    sections.push(thLines.join('\n'));
  }

  sections.push('</arc_world_evolution>');
  return sections.join('\n\n');
}

/**
 * Builds a complete SillyTavern World Info JSON object from the current ledger state.
 */
export function buildDynamicWorldbookData(ledger, { userName = '主角', peerDepth = 2, worldDepth = 3 } = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const entries = {};
  let uid = 0;

  // Entry 0: World-level evolution (constant)
  const worldContent = buildWorldEvolutionContent(safeLedger, userName);
  entries[String(uid)] = makeSTEntry({
    uid,
    comment: '【世界整体演化与大事件总览】',
    keys: [],
    content: worldContent,
    constant: true,
    position: 4,
    depth: worldDepth,
    order: 100,
  });
  uid++;

  // Entries 1..N: One keyword-activated entry per non-merged peer
  const peers = Object.values(safeLedger.peers || {})
    .filter(p => p && typeof p === 'object' && p.status !== 'merged' && (p.name || p.id))
    .sort((a, b) => {
      const rank = t => (t === 'core' ? 0 : (t === 'recurring' ? 1 : 2));
      return rank(a.tier) - rank(b.tier) || String(a.id).localeCompare(String(b.id));
    });

  for (const peer of peers) {
    const keySet = new Set();
    if (peer.name && String(peer.name).trim()) keySet.add(String(peer.name).trim());
    for (const alias of Array.isArray(peer.aliases) ? peer.aliases : []) {
      const clean = String(alias || '').trim();
      if (clean.length >= 2) keySet.add(clean);
    }
    const keys = Array.from(keySet);
    if (keys.length === 0) continue;

    const content = buildPeerEntryContent(safeLedger, peer, userName);
    entries[String(uid)] = makeSTEntry({
      uid,
      comment: `【角色演化档案】${peer.name || peer.id}`,
      keys,
      content,
      constant: false,
      position: 4,
      depth: peerDepth,
      order: 120 + uid,
    });
    uid++;
  }

  return { entries, entryCount: uid, peerEntryCount: Math.max(0, uid - 1) };
}

/**
 * Syncs the generated dynamic worldbook to SillyTavern's native World Info storage
 * and optionally binds it to `ctx.chatMetadata.world_info` (without clobbering user books).
 */
export async function syncDynamicWorldbookToHost({
  ctx,
  ledger,
  charName = '角色',
  userName = '主角',
  fetchImpl = globalThis.fetch,
  bindToChat = true,
} = {}) {
  if (!ctx || !ledger) {
    return { synced: false, reason: 'missing_context_or_ledger' };
  }
  const bookName = buildDynamicWorldbookName({
    charName,
    ledgerId: ledger.ledgerId,
    chatId: ctx.chatId,
  });
  if (!isManagedDynamicWorldbook(bookName)) {
    throw new Error(`安全拦截：拒绝写入非狐影笺托管的世界书 (${bookName})`);
  }
  const built = buildDynamicWorldbookData(ledger, { userName });
  if (!built?.entries || Object.keys(built.entries).length === 0) {
    return { synced: false, reason: 'empty_entries' };
  }
  const payload = { entries: built.entries };

  let saved = false;
  try {
    if (typeof ctx.saveWorldInfo === 'function') {
      await ctx.saveWorldInfo(bookName, payload, true);
      saved = true;
    }
  } catch {
    saved = false;
  }

  if (!saved && typeof fetchImpl === 'function') {
    const headers = typeof ctx.getRequestHeaders === 'function'
      ? ctx.getRequestHeaders()
      : { 'Content-Type': 'application/json' };
    const resp = await fetchImpl('/api/worldinfo/edit', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: bookName, data: payload }),
    });
    if (!resp?.ok) {
      throw new Error(`保存动态世界书失败: HTTP ${resp?.status || 'unknown'}`);
    }
    saved = true;
  }

  if (!saved) {
    throw new Error('当前环境缺少 saveWorldInfo 或 fetch 接口，无法写入动态世界书');
  }

  let bound = false;
  if (bindToChat && ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
    const currentChatBook = ctx.chatMetadata.world_info;
    if (!currentChatBook || isManagedDynamicWorldbook(currentChatBook)) {
      if (currentChatBook !== bookName) {
        ctx.chatMetadata.world_info = bookName;
        if (typeof ctx.saveMetadata === 'function') {
          await ctx.saveMetadata();
        } else {
          ctx.saveMetadataDebounced?.();
        }
      }
      bound = true;
    }
  }

  try {
    await ctx.updateWorldInfoList?.();
  } catch {
    // non-fatal
  }

  return {
    synced: true,
    bookName,
    entryCount: built.entryCount,
    peerEntryCount: built.peerEntryCount,
    bound,
  };
}
