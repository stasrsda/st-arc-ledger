/**
 * ArcLedger v2 Checkpointed Frozen Wide-Prefix & Volatile @D1 Delta Compiler
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Prompt Architecture:
 *   1. Frozen Static Prefix (<arc_ledger_static>): byte-identical between Reflector cycles
 *      to keep KV Prompt Cache warm, never includes volatile worldState.sceneState, applies
 *      sliding-window dedup (cutoff = max(-1, lastArchivedFloor - recentWindow)), and enforces
 *      strict priority trimming within budgetTokens.
 *   2. Volatile @D1 Dynamic Injection (<arc_ledger_dynamic>):
 *      - Header: current sceneState + post-checkpoint observation delta + MVU recent deltas
 *        (never counts against the anti-recitation briefing cap).
 *      - Restrained Recall / Tension Briefing: Mode 1 (pure_wide_prefix, <= 4 items, gated
 *        habits) or Mode 2/3 (hybrid_subagent / native_main_tools, <= 5 items), with inline
 *        epistemic warnings that never consume extra cap slots.
 */

import {
  estimateTokens,
  extractSearchGrams,
  scoreQueryOverlap,
} from './local-search.js';

export const BUDGET_PRESETS = Object.freeze({
  light: 6000,
  standard: 18000,
  deep_sandbox: 45000,
});

const DEFAULT_RECENT_WINDOW = 12;
const MODE1_BRIEFING_CAP = 4;
const MODE2_BRIEFING_CAP = 5;
const ANTI_RECITATION_INSTRUCTION =
  '以下为幕后事实与情绪参考，请自然融入语气与细节，切勿一次罗列全部记忆';

function resolveBudgetTokens(options = {}) {
  if (Number.isFinite(options?.budgetTokens) && Number(options.budgetTokens) > 0) {
    return Math.floor(Number(options.budgetTokens));
  }
  const preset = options?.budgetPreset;
  if (preset && Object.prototype.hasOwnProperty.call(BUDGET_PRESETS, preset)) {
    return BUDGET_PRESETS[preset];
  }
  return BUDGET_PRESETS.standard;
}

function resolvePeerLabel(ledger, peerId) {
  if (!peerId) return '';
  if (peerId === 'user') return 'user';
  const peer = ledger?.peers?.[peerId];
  return peer?.name ? `${peer.name}(${peerId})` : String(peerId);
}

function formatPeerList(ledger, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return '';
  return ids.map(id => resolvePeerLabel(ledger, id)).filter(Boolean).join(', ');
}

function buildMvuTrackedSets(ledger, options = {}) {
  if (options?.mvuDedup === false) {
    return { exactSet: new Set(), leafSet: new Set() };
  }
  const rawKeys = [
    ...(Array.isArray(ledger?.mvuMirror?.trackedKeys) ? ledger.mvuMirror.trackedKeys : []),
    ...(Array.isArray(options?.mvuTrackedKeys) ? options.mvuTrackedKeys : []),
    ...(Array.isArray(options?.mvuMirror?.trackedKeys) ? options.mvuMirror.trackedKeys : []),
  ];
  const exactSet = new Set();
  const leafSet = new Set();
  for (const raw of rawKeys) {
    if (typeof raw !== 'string') continue;
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    exactSet.add(norm);
    const dotIdx = norm.lastIndexOf('.');
    if (dotIdx >= 0 && dotIdx < norm.length - 1) {
      leafSet.add(norm.slice(dotIdx + 1));
    }
  }
  return { exactSet, leafSet };
}

function isColumnMvuTracked(col, primaryKey, mvuSets) {
  const keyLower = String(col?.key || '').trim().toLowerCase();
  const labelLower = String(col?.label || '').trim().toLowerCase();
  const isPk = keyLower && keyLower === String(primaryKey || '').trim().toLowerCase();
  if (keyLower && mvuSets.exactSet.has(keyLower)) return true;
  if (labelLower && mvuSets.exactSet.has(labelLower)) return true;
  if (!isPk && ((keyLower && mvuSets.leafSet.has(keyLower)) || (labelLower && mvuSets.leafSet.has(labelLower)))) {
    return true;
  }
  return false;
}

function formatClaimText(claim) {
  if (!claim) return '';
  if (typeof claim === 'string') return claim.trim();
  const body = claim.claim ?? claim.text ?? claim.statement ?? claim.content ?? '';
  if (!body) return '';
  return claim.speaker ? `${claim.speaker}:${body}` : String(body);
}

function formatObservationLine(ledger, obs) {
  const floorTag = obs.sourceFloor != null ? `#${obs.sourceFloor}楼` : '全局';
  const frameTag = obs.frame && obs.frame !== 'present' ? `|框架:${obs.frame}` : '';
  const timeTag = obs.storyTime ? `|${obs.storyTime}` : '';
  const pinTag = obs.pinned ? '|置顶' : '';
  const knownText = formatPeerList(ledger, obs.knownBy);
  const knownSegment = knownText ? ` [知情:${knownText}]` : '';

  const claimParts = Array.isArray(obs.claims)
    ? obs.claims.map(formatClaimText).filter(Boolean)
    : [];
  const claimSegment = claimParts.length > 0 ? ` [声称:${claimParts.join('；')}]` : '';

  const quoteLines = Array.isArray(obs.verifiedQuotes)
    ? obs.verifiedQuotes
      .filter(q => q && q.text && q.verified !== false)
      .map(q => `  「${q.speaker ? `${resolvePeerLabel(ledger, q.speaker)}：` : ''}${q.text}」`)
    : [];

  const header = `- [${obs.id}|${floorTag}|${obs.category || 'event'}${timeTag}${frameTag}${pinTag}] ${obs.fact || ''}${knownSegment}${claimSegment}`;
  return quoteLines.length > 0 ? `${header}\n${quoteLines.join('\n')}` : header;
}

function formatActivePeerLine(peer) {
  const aliasText = Array.isArray(peer.aliases) && peer.aliases.length > 0
    ? ` (别名:${peer.aliases.join('/')})`
    : '';
  const locText = peer.currentLocationId ? ` | 位置:${peer.currentLocationId}` : '';
  const summaryText = peer.summary ? ` | 简述:${peer.summary}` : '';
  const mindsetText = peer.currentMindset ? ` | 心境:${peer.currentMindset}` : '';
  const notes = Array.isArray(peer.epistemicNotes)
    ? peer.epistemicNotes.map(n => (typeof n === 'string' ? n : n?.text)).filter(Boolean)
    : [];
  const noteText = notes.length > 0 ? ` | 认知盲区:${notes.join('；')}` : '';
  return `- [角色:${peer.name}(${peer.id})|${peer.tier}${aliasText}]${locText}${summaryText}${mindsetText}${noteText}`;
}

function formatRelationLine(ledger, rel) {
  const fromLabel = resolvePeerLabel(ledger, rel.fromId);
  const toLabel = resolvePeerLabel(ledger, rel.toId);
  const parts = [];
  if (rel.label) parts.push(`关系:${rel.label}`);
  if (rel.surfaceAttitude) parts.push(`表层:${rel.surfaceAttitude}`);
  if (rel.innerAttitude) parts.push(`内在:${rel.innerAttitude}`);
  if (rel.emotionalArc) parts.push(`走向:${rel.emotionalArc}`);
  if (Array.isArray(rel.attitudeHistory) && rel.attitudeHistory.length > 0) {
    const trail = rel.attitudeHistory
      .slice(-8)
      .map(h => {
        const seg = [h.surfaceAttitude ? `表:${h.surfaceAttitude}` : '', h.innerAttitude ? `里:${h.innerAttitude}` : ''].filter(Boolean).join('/');
        return `#${h.floor ?? 0}楼[${seg}]`;
      })
      .filter(Boolean);
    if (trail.length > 0) parts.push(`过往态度轨迹:${trail.join(' → ')}`);
  }

  const openKnots = Array.isArray(rel.openKnots)
    ? rel.openKnots.filter(k => k && k.status !== 'resolved')
    : [];
  if (openKnots.length > 0) {
    parts.push(`未解心结:${openKnots.map(k => `${k.desc}(${k.intensity || 'medium'})`).join('；')}`);
  }
  if (Array.isArray(rel.secretsWithheld) && rel.secretsWithheld.length > 0) {
    parts.push(`隐瞒:${rel.secretsWithheld.join('；')}`);
  }
  if (Array.isArray(rel.debtsAndPromises) && rel.debtsAndPromises.length > 0) {
    parts.push(`债约:${rel.debtsAndPromises.join('；')}`);
  }
  if (Array.isArray(rel.sharedHabits) && rel.sharedHabits.length > 0) {
    const habitTexts = rel.sharedHabits.map(h => `${h.cue}->${h.behavior}`);
    parts.push(`默契习惯:${habitTexts.join('；')}`);
  }
  return `- [关系:${fromLabel} -> ${toLabel}] ${parts.join(' | ')}`;
}

function formatThreadLine(ledger, th) {
  const peersText = formatPeerList(ledger, th.involvedPeers);
  const knownText = formatPeerList(ledger, th.knownBy);
  const cuesText = Array.isArray(th.triggerCues) && th.triggerCues.length > 0
    ? ` | 触发词:${th.triggerCues.join('/')}`
    : '';
  return `- [${th.status}|${th.type || 'plot'}|${th.id}] ${th.title || ''}：${th.detail || ''}${peersText ? ` (涉及:${peersText})` : ''}${knownText ? ` [知情:${knownText}]` : ''}${cuesText}`;
}

function formatWorldEntryLine(kind, entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (kind === 'locations') {
    const extras = [entry.status, entry.description, Array.isArray(entry.clues) ? entry.clues.join('；') : '']
      .filter(Boolean).join(' | ');
    return `- [地点:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  if (kind === 'factions') {
    const extras = [entry.stance, entry.currentActivity, entry.relationsSummary, entry.description]
      .filter(Boolean).join(' | ');
    return `- [势力:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  if (kind === 'items') {
    const extras = [
      entry.owner ? `持有:${entry.owner}` : '',
      entry.origin,
      entry.secrets,
      entry.triggerMeaning,
      entry.description,
    ].filter(Boolean).join(' | ');
    return `- [物品:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  return '';
}

function formatCustomTableRows(table, mvuSets) {
  const schema = table?.schema;
  if (!schema || schema.injectInPrefix === false) return [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  if (rows.length === 0) return [];

  const maxRows = Number.isFinite(schema.maxRowsInPrefix) ? Math.max(0, schema.maxRowsInPrefix) : 60;
  const visibleCols = (Array.isArray(schema.columns) ? schema.columns : [])
    .filter(col => !isColumnMvuTracked(col, schema.primaryKey, mvuSets));

  if (visibleCols.length === 0) return [];

  const lines = [];
  for (const row of rows.slice(0, maxRows)) {
    if (!row || typeof row !== 'object') continue;
    const pairs = [];
    for (const col of visibleCols) {
      const val = row[col.key];
      if (val === undefined || val === null || val === '') continue;
      const formatted = Array.isArray(val) ? val.join('、') : String(val);
      pairs.push(`${col.label || col.key}:${formatted}`);
    }
    if (pairs.length > 0) {
      lines.push(`- [${schema.name || schema.tableId}] ${pairs.join(' | ')}`);
    }
  }
  return lines;
}

const STATIC_SECTION_HEADERS = Object.freeze({
  epochs: '【宏观篇章骨架】',
  observations: '【高保真核心记忆（滑窗外与置顶）】',
  peers: '【在场与核心人物档案及关系图谱】',
  threads: '【未完线程与悬念】',
  world: '【静态世界设定与自定义状态表】',
});

const STATIC_SECTION_ORDER = ['epochs', 'observations', 'peers', 'threads', 'world'];

function renderStaticPrefixText(acceptedBlocks) {
  if (acceptedBlocks.length === 0) return '';
  const bySection = new Map(STATIC_SECTION_ORDER.map(s => [s, []]));
  for (const blk of acceptedBlocks) {
    if (bySection.has(blk.section)) {
      bySection.get(blk.section).push(blk);
    }
  }

  const sectionTexts = [];
  for (const sec of STATIC_SECTION_ORDER) {
    const items = bySection.get(sec);
    if (!items || items.length === 0) continue;
    items.sort((a, b) => a.orderIndex - b.orderIndex);
    sectionTexts.push(`${STATIC_SECTION_HEADERS[sec]}\n${items.map(i => i.text).join('\n')}`);
  }

  if (sectionTexts.length === 0) return '';
  return `<arc_ledger_static>\n${sectionTexts.join('\n\n')}\n</arc_ledger_static>`;
}

/**
 * Compiles a frozen checkpointed static prefix snapshot (<arc_ledger_static>) strictly
 * within budgetTokens priority order, omitting volatile worldState.sceneState and
 * ordinary non-pinned observations inside the recentWindow sliding window.
 *
 * @param {object} ledger
 * @param {object} [options]
 * @returns {{ text: string, checkpointFloor: number, tokenEstimate: number, generatedAt: number, reusedTurns: number }}
 */
export function compileStaticPrefixSnapshot(ledger = {}, options = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const budgetTokens = resolveBudgetTokens(options);
  const recentWindow = Number.isFinite(options?.recentWindow)
    ? Math.max(0, Math.floor(Number(options.recentWindow)))
    : DEFAULT_RECENT_WINDOW;
  const checkpointFloor = Number.isFinite(safeLedger.lastArchivedFloor) ? safeLedger.lastArchivedFloor : -1;
  const cutoff = Math.max(-1, checkpointFloor - recentWindow);
  const mvuSets = buildMvuTrackedSets(safeLedger, options);

  const candidates = [];
  let orderSeq = 0;

  // Priority 1: Epochs skeleton
  const epochs = Array.isArray(safeLedger.epochs) ? [...safeLedger.epochs] : [];
  epochs.sort((a, b) => (a?.startFloor ?? 0) - (b?.startFloor ?? 0));
  for (const ep of epochs) {
    if (!ep || typeof ep !== 'object') continue;
    const extras = [
      Array.isArray(ep.keyTurns) && ep.keyTurns.length > 0 ? `关键转折:${ep.keyTurns.join('、')}` : '',
      Array.isArray(ep.consequences) && ep.consequences.length > 0 ? `后续影响:${ep.consequences.join('、')}` : '',
    ].filter(Boolean).join(' | ');
    const text = `- [${ep.id || 'ep'}|#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}楼] ${ep.title || '篇章'}：${ep.summary || ''}${extras ? ` (${extras})` : ''}`;
    candidates.push({ priority: 1, subPriority: 0, orderIndex: orderSeq++, section: 'epochs', text });
  }

  // Priority 2: Out-of-window high-fidelity active observations (+ pinned)
  const activeObs = (Array.isArray(safeLedger.observations) ? safeLedger.observations : [])
    .filter(obs => {
      if (!obs || typeof obs !== 'object') return false;
      if (obs.archived === true) return false;
      if (obs.pinned === true) return true;
      if (obs.sourceFloor === null || obs.sourceFloor === undefined) return true;
      return obs.sourceFloor <= cutoff;
    })
    .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

  for (const obs of activeObs) {
    const importanceRank = obs.pinned ? 0 : (obs.priority === 'high' ? 1 : 2);
    candidates.push({
      priority: 2,
      subPriority: importanceRank,
      orderIndex: orderSeq++,
      section: 'observations',
      text: formatObservationLine(safeLedger, obs),
    });
  }

  // Priority 3: Active core/recurring peers + directed relations + 1-line dormant peer index
  const allPeers = Object.values(safeLedger.peers || {}).filter(p => p && typeof p === 'object' && p.status !== 'merged');
  const activeCorePeers = allPeers.filter(
    p => p.status !== 'dormant' && p.status !== 'deceased' && (p.tier === 'core' || p.tier === 'recurring'),
  );
  activeCorePeers.sort((a, b) => {
    const tierDiff = (a.tier === 'core' ? 0 : 1) - (b.tier === 'core' ? 0 : 1);
    return tierDiff !== 0 ? tierDiff : String(a.id).localeCompare(String(b.id));
  });

  for (const peer of activeCorePeers) {
    candidates.push({
      priority: 3,
      subPriority: peer.tier === 'core' ? 0 : 1,
      orderIndex: orderSeq++,
      section: 'peers',
      text: formatActivePeerLine(peer),
    });
  }

  const inactivePeerIds = new Set(
    Object.values(safeLedger.peers || {})
      .filter(p => p && (p.status === 'merged' || p.status === 'dormant'))
      .map(p => p.id),
  );
  for (const rel of Array.isArray(safeLedger.relations) ? safeLedger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    if (inactivePeerIds.has(rel.fromId) || inactivePeerIds.has(rel.toId)) continue;
    candidates.push({
      priority: 3,
      subPriority: 2,
      orderIndex: orderSeq++,
      section: 'peers',
      text: formatRelationLine(safeLedger, rel),
    });
  }

  const dormantPeers = allPeers.filter(p => p.status === 'dormant');
  if (dormantPeers.length > 0) {
    const foldedEntries = dormantPeers.map(
      p => `${p.name || p.id}(${p.id}/${p.tier || 'transient'}${p.lastSeenFloor != null ? `/#${p.lastSeenFloor}楼` : ''})`,
    );
    candidates.push({
      priority: 3,
      subPriority: 3,
      orderIndex: orderSeq++,
      section: 'peers',
      text: `- [休眠人物索引] ${foldedEntries.join('；')}`,
    });
  }

  // Priority 4: Open / armed threads
  const openThreads = (Array.isArray(safeLedger.threads) ? safeLedger.threads : [])
    .filter(th => th && (th.status === 'armed' || th.status === 'open'))
    .sort((a, b) => (a.status === 'armed' ? 0 : 1) - (b.status === 'armed' ? 0 : 1));

  for (const th of openThreads) {
    candidates.push({
      priority: 4,
      subPriority: th.status === 'armed' ? 0 : 1,
      orderIndex: orderSeq++,
      section: 'threads',
      text: formatThreadLine(safeLedger, th),
    });
  }

  // Priority 5: Static world tables (never sceneState!) & customTables (respecting disabledBuiltins & mvuTrackedKeys)
  const disabledSet = new Set(
    (Array.isArray(safeLedger.disabledBuiltins) ? safeLedger.disabledBuiltins : [])
      .map(s => String(s).trim().toLowerCase()),
  );
  const worldState = safeLedger.worldState || {};
  for (const kind of ['locations', 'factions', 'items']) {
    if (disabledSet.has(kind)) continue;
    for (const entry of Array.isArray(worldState[kind]) ? worldState[kind] : []) {
      const line = formatWorldEntryLine(kind, entry);
      if (line) {
        candidates.push({ priority: 5, subPriority: 0, orderIndex: orderSeq++, section: 'world', text: line });
      }
    }
  }

  for (const table of Object.values(safeLedger.customTables || {})) {
    for (const line of formatCustomTableRows(table, mvuSets)) {
      candidates.push({ priority: 5, subPriority: 1, orderIndex: orderSeq++, section: 'world', text: line });
    }
  }

  // Strict priority allocation pass
  const ordered = [...candidates].sort(
    (a, b) => (a.priority - b.priority) || (a.subPriority - b.subPriority) || (a.orderIndex - b.orderIndex),
  );

  const wrapperReserve = estimateTokens('<arc_ledger_static>\n\n</arc_ledger_static>') + 25;
  let remaining = Math.max(0, budgetTokens - wrapperReserve);
  const accepted = [];

  for (const blk of ordered) {
    const cost = estimateTokens(blk.text) + 2;
    if (cost <= remaining) {
      accepted.push(blk);
      remaining -= cost;
    }
  }

  // Exact verification & trim guarantee: tokenEstimate <= budgetTokens
  let text = renderStaticPrefixText(accepted);
  while (accepted.length > 0 && estimateTokens(text) > budgetTokens) {
    accepted.pop();
    text = renderStaticPrefixText(accepted);
  }

  if (estimateTokens(text) > budgetTokens) {
    text = '';
  }

  return {
    text,
    checkpointFloor,
    tokenEstimate: estimateTokens(text),
    generatedAt: Date.now(),
    reusedTurns: 0,
  };
}

/**
 * Returns the frozen static prefix snapshot without rebuilding between Reflector cycles
 * (keeping snapshot.text byte-identical and incrementing reusedTurns), unless missing
 * or options.forceRefresh is truthy.
 *
 * @param {object} ledger
 * @param {object} [options]
 * @returns {{ snapshot: object, rebuilt: boolean }}
 */
export function getOrRefreshStaticPrefix(ledger, options = {}) {
  const existing = ledger?.staticPrefixSnapshot;
  if (existing && typeof existing === 'object' && typeof existing.text === 'string' && !options?.forceRefresh) {
    existing.reusedTurns = (existing.reusedTurns || 0) + 1;
    return { snapshot: existing, rebuilt: false };
  }

  const snapshot = compileStaticPrefixSnapshot(ledger, options);
  if (ledger && typeof ledger === 'object') {
    ledger.staticPrefixSnapshot = snapshot;
  }
  return { snapshot, rebuilt: true };
}

function buildEpistemicWarningForKnownBy(ledger, knownBy, presentPeers) {
  if (!Array.isArray(knownBy) || knownBy.length === 0) return '';
  if (!Array.isArray(presentPeers) || presentPeers.length === 0) return '';
  const knownSet = new Set(knownBy);
  const uninformed = presentPeers.filter(pid => pid && pid !== 'user' && !knownSet.has(pid));
  if (uninformed.length === 0) return '';
  const knownNames = knownBy.map(pid => ledger?.peers?.[pid]?.name || pid).join(', ');
  const uninformedNames = uninformed.map(pid => ledger?.peers?.[pid]?.name || pid).join(', ');
  return `⚠️ 仅[${knownNames}]知晓，[${uninformedNames}]不知情`;
}

function selectMode1BriefingItems({ ledger, latestUserText, currentFloor, presentPeers, mutateHabitCooldown }) {
  const queryGrams = extractSearchGrams(latestUserText);
  const presentSet = new Set(presentPeers || []);
  const candidates = [];

  // 1. Urgent / armed / open threads
  for (const th of Array.isArray(ledger?.threads) ? ledger.threads : []) {
    if (!th || (th.status !== 'armed' && th.status !== 'open')) continue;
    const isArmed = th.status === 'armed';
    const lexical = scoreQueryOverlap(
      queryGrams,
      `${th.title || ''} ${th.detail || ''}`,
      [...(th.triggerCues || []), ...(th.involvedPeers || [])],
    );
    const peerBoost = (th.involvedPeers || []).some(pid => presentSet.has(pid)) ? 1.5 : 0;
    const score = (isArmed ? 10 : 1) + lexical * 3 + peerBoost;
    const epistemicWarning = buildEpistemicWarningForKnownBy(ledger, th.knownBy, presentPeers);
    const body = `[${isArmed ? '待推进线索' : '未完线程'}·${th.id}] ${th.title || ''}：${th.detail || ''}`;
    candidates.push({
      kind: 'thread',
      score,
      orderKey: `${isArmed ? '0' : '1'}_${th.id}`,
      text: epistemicWarning ? `${body} (${epistemicWarning})` : body,
    });
  }

  // 2. Open emotional knots on active relations
  const intensityRank = { high: 3.0, medium: 1.8, low: 0.8 };
  const mergedPeerIds = new Set(
    Object.values(ledger?.peers || {}).filter(p => p && p.status === 'merged').map(p => p.id),
  );
  for (const rel of Array.isArray(ledger?.relations) ? ledger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    if (mergedPeerIds.has(rel.fromId) || mergedPeerIds.has(rel.toId)) continue;
    const involvesPresent = presentSet.has(rel.fromId) || presentSet.has(rel.toId);
    const peerBoost = involvesPresent ? 2.0 : 0;
    const fromLabel = ledger?.peers?.[rel.fromId]?.name || rel.fromId;
    const toLabel = ledger?.peers?.[rel.toId]?.name || rel.toId;

    for (const knot of Array.isArray(rel.openKnots) ? rel.openKnots : []) {
      if (!knot || knot.status !== 'open') continue;
      const lexical = scoreQueryOverlap(queryGrams, knot.desc || '', [fromLabel, toLabel]);
      const score = (intensityRank[knot.intensity] ?? 1.5) + peerBoost + lexical * 2.5;
      candidates.push({
        kind: 'knot',
        score,
        orderKey: `2_${knot.id}`,
        text: `[未解心结·${fromLabel}->${toLabel}] ${knot.desc || ''}（程度:${knot.intensity || 'medium'}）`,
      });
    }
  }

  // 3. Habit cues strictly gated by evidenceFloors.length >= 2 and cooldown
  let bestHabit = null;
  for (const rel of Array.isArray(ledger?.relations) ? ledger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    const involvesPresent = presentSet.size === 0 || presentSet.has(rel.fromId) || presentSet.has(rel.toId);
    if (!involvesPresent) continue;
    const fromLabel = ledger?.peers?.[rel.fromId]?.name || rel.fromId;
    const toLabel = ledger?.peers?.[rel.toId]?.name || rel.toId;

    for (const habit of Array.isArray(rel.sharedHabits) ? rel.sharedHabits : []) {
      if (!habit || typeof habit !== 'object') continue;
      const evidenceCount = Array.isArray(habit.evidenceFloors) ? habit.evidenceFloors.length : 0;
      if (evidenceCount < 2) continue;
      const cooldown = Number.isFinite(habit.cooldownFloors) ? habit.cooldownFloors : 8;
      const lastFired = Number.isFinite(habit.lastTriggeredFloor) ? habit.lastTriggeredFloor : -Infinity;
      if (currentFloor - lastFired < cooldown) continue;

      const lexical = scoreQueryOverlap(queryGrams, `${habit.cue || ''} ${habit.behavior || ''}`, [habit.cue || '']);
      const score = 2.5 + lexical * 4.0 + (presentSet.has(rel.toId) || presentSet.has(rel.fromId) ? 1.0 : 0);
      if (!bestHabit || score > bestHabit.score) {
        bestHabit = {
          kind: 'habit',
          score,
          orderKey: `3_${habit.id}`,
          habitRef: habit,
          text: `[相处习惯参考·${fromLabel}/${toLabel}] 当「${habit.cue || ''}」时，${habit.behavior || ''}`,
        };
      }
    }
  }
  if (bestHabit) {
    candidates.push(bestHabit);
  }

  candidates.sort((a, b) => (b.score - a.score) || a.orderKey.localeCompare(b.orderKey));
  const selected = candidates.slice(0, MODE1_BRIEFING_CAP);

  if (mutateHabitCooldown) {
    for (const item of selected) {
      if (item.kind === 'habit' && item.habitRef) {
        item.habitRef.lastTriggeredFloor = currentFloor;
      }
    }
  }

  return selected.map(item => `- ${item.text}`);
}

function formatSubagentBriefingItems(subagentBriefing) {
  const rawItems = Array.isArray(subagentBriefing?.items) ? subagentBriefing.items : [];
  const lines = [];
  for (const item of rawItems) {
    if (lines.length >= MODE2_BRIEFING_CAP) break;
    if (!item) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) lines.push(`- ${trimmed}`);
      continue;
    }
    if (typeof item !== 'object') continue;
    const titlePart = item.title ? `[${item.title}] ` : '';
    const body = item.content ?? item.text ?? item.summary ?? item.detail ?? item.desc ?? item.cue ?? '';
    const quoteText = typeof item.quote === 'string' ? item.quote.trim() : '';
    const quoteFloorTag = item.quoteFloor != null && Number.isFinite(Number(item.quoteFloor))
      ? `[F${Number(item.quoteFloor)}]`
      : '';
    const quotePart = quoteText ? ` 「${quoteText}」${quoteFloorTag}` : '';
    const mainText = `${titlePart}${body}${quotePart}`.trim();
    if (!mainText && !item.epistemicWarning) continue;
    const warning = item.epistemicWarning ? ` (${String(item.epistemicWarning).trim()})` : '';
    lines.push(`- ${mainText}${warning}`);
  }
  return lines;
}

/**
 * Compiles the volatile @D1 dynamic injection (<arc_ledger_dynamic>) consisting of:
 *   1. Header: worldState.sceneState + post-checkpoint observation deltas + MVU recent deltas
 *      (never counts against the anti-recitation briefing cap).
 *   2. Restrained Recall / Tension Briefing: Mode 1 (<= 4) or Mode 2/3 (<= 5), with inline
 *      epistemic warnings and anti-recitation playing instruction.
 *
 * @param {object} params
 * @returns {{ text: string, tokenEstimate: number, deltaCount: number, briefingCount: number }}
 */
export function compileDynamicInjection({
  ledger = {},
  latestUserText = '',
  currentChatLength,
  mode = 'pure_wide_prefix',
  subagentBriefing = null,
  mvuMirror = null,
  options = {},
} = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  // Section 1: Header (Current Scene + Post-Checkpoint Delta + MVU Recent Deltas)
  const ss = safeLedger.worldState?.sceneState || {};
  const presentPeers = Array.isArray(ss.presentPeers) ? ss.presentPeers : [];
  const sceneParts = [];
  if (ss.storyTime) sceneParts.push(`时间:${ss.storyTime}`);
  if (ss.location) sceneParts.push(`地点:${ss.location}`);
  if (presentPeers.length > 0) sceneParts.push(`在场:${formatPeerList(safeLedger, presentPeers)}`);
  if (ss.atmosphere) sceneParts.push(`氛围:${ss.atmosphere}`);
  if (ss.ongoingActivity) sceneParts.push(`状态:${ss.ongoingActivity}`);

  const checkpointFloor = Number.isFinite(options?.checkpointFloor)
    ? options.checkpointFloor
    : (safeLedger.staticPrefixSnapshot?.checkpointFloor ?? safeLedger.lastArchivedFloor ?? -1);

  const postCheckpointObs = (Array.isArray(safeLedger.observations) ? safeLedger.observations : [])
    .filter(obs => obs && obs.archived !== true && obs.sourceFloor != null && obs.sourceFloor > checkpointFloor)
    .sort((a, b) => a.sourceFloor - b.sourceFloor);

  const effectiveMvu = mvuMirror || safeLedger.mvuMirror;
  const mvuDeltas = Array.isArray(effectiveMvu?.recentDeltas) ? effectiveMvu.recentDeltas : [];

  const headerLines = [];
  if (sceneParts.length > 0) {
    headerLines.push(`- 当前场景：${sceneParts.join(' | ')}`);
  }
  for (const obs of postCheckpointObs) {
    headerLines.push(`- [快照后新增|#${obs.sourceFloor}楼] ${obs.fact || ''}${obs.knownBy?.length ? ` [知情:${formatPeerList(safeLedger, obs.knownBy)}]` : ''}`);
  }
  if (mvuDeltas.length > 0) {
    const deltaStrings = mvuDeltas
      .map(d => (typeof d === 'string' ? d : (d?.formatted || (d?.path ? `${d.path}: ${d.before} -> ${d.after}` : ''))))
      .filter(Boolean);
    if (deltaStrings.length > 0) {
      headerLines.push(`- 近期数值变动：${deltaStrings.join('；')}`);
    }
  }

  // Section 2: Restrained Recall / Tension Briefing
  const currentFloor = Number.isFinite(options?.currentFloor)
    ? Math.floor(Number(options.currentFloor))
    : (Number.isFinite(currentChatLength) && currentChatLength > 0
      ? Math.floor(currentChatLength) - 1
      : (safeLedger.lastArchivedFloor ?? -1) + 1);

  const isSubagentOrToolMode = mode === 'hybrid_subagent' || mode === 'native_main_tools';
  const briefingLines = isSubagentOrToolMode
    ? formatSubagentBriefingItems(subagentBriefing)
    : selectMode1BriefingItems({
      ledger: safeLedger,
      latestUserText,
      currentFloor,
      presentPeers,
      mutateHabitCooldown: Boolean(options?.mutateHabitCooldown),
    });

  const sections = [];
  if (headerLines.length > 0) {
    sections.push(`【当前场景与近期增量】\n${headerLines.join('\n')}`);
  }
  if (briefingLines.length > 0) {
    sections.push(`【克制情绪与伏笔简报】\n（${ANTI_RECITATION_INSTRUCTION}）\n${briefingLines.join('\n')}`);
  }

  const text = sections.length > 0
    ? `<arc_ledger_dynamic>\n${sections.join('\n\n')}\n</arc_ledger_dynamic>`
    : '';

  return {
    text,
    tokenEstimate: estimateTokens(text),
    deltaCount: postCheckpointObs.length,
    briefingCount: briefingLines.length,
  };
}
