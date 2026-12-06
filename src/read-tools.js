/**
 * Unified 4 Read-Only Memory Recall Tools Core (ArcLedger v2).
 *
 * Shared by Mode 2 (src/subagent-runner.js) and Mode 3 (src/native-tools-bridge.js).
 * Strictly read-only: never mutates `ledger`, `chat`, or caller arguments.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import { cleanChatRange } from './regex-cleaner.js';
import { extractSearchGrams, scoreQueryOverlap } from './local-search.js';

const MAX_FLOORS_PER_CALL = 6;
const MAX_TOTAL_TEXT_CHARS = 12000;
const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_MAX_TABLE_ROWS = 50;
const MAX_TABLE_ROWS = 100;
const ALL_SEARCH_TYPES = Object.freeze(['observations', 'threads', 'relations', 'customTables']);
const ROW_META_KEYS = new Set(['sourceFloor', 'lockedFields', 'fieldLockFloors', 'userLocked', 'updatedAt']);

export const READ_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_memory_index',
      description:
        'List the macro memory index: epochs, dormant peers, custom table schemas, relation count, and waterline metadata.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_ledger',
      description:
        'Search observations (active and optionally archived), narrative threads, directed relations, and custom table rows using lexical/CJK bigram overlap and optional semantic recall.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords or natural-language search query',
          },
          includeArchived: {
            type: 'boolean',
            description: 'Include archived/folded observations when true (default false)',
          },
          peerId: {
            type: 'string',
            description: 'Optional peer ID (or peer name/alias) filter',
          },
          category: {
            type: 'string',
            description: 'Optional observation category filter',
          },
          frame: {
            type: 'string',
            description: 'Optional observation frame filter (present, flashback, dream, hypothetical, ooc)',
          },
          types: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['observations', 'threads', 'relations', 'customTables'],
            },
            description: 'Optional subset of ledger record types to search',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_SEARCH_LIMIT,
            description: 'Maximum number of hits to return (default 15, max 50)',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_raw_floors',
      description:
        'Read original chat dialogue floors in an inclusive range, clamped to at most 6 floors and 12000 total chars. Cleans reasoning/system tags by default.',
      parameters: {
        type: 'object',
        properties: {
          startFloor: {
            type: 'integer',
            minimum: 0,
            description: 'Inclusive 0-based start floor index',
          },
          endFloor: {
            type: 'integer',
            minimum: 0,
            description: 'Inclusive 0-based end floor index (clamped to startFloor + 5)',
          },
          cleaned: {
            type: 'boolean',
            description: 'Strip <think>/regex noise when true (default true); preserve raw text when false',
          },
        },
        required: ['startFloor'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_entities_and_tables',
      description:
        'Inspect full peer profiles (including dormant/deceased peers), directed relations involving them, custom table rows, and optional MVU mirror snapshot.',
      parameters: {
        type: 'object',
        properties: {
          peerIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Peer IDs to inspect in full detail',
          },
          tableIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Custom table IDs whose rows should be returned',
          },
          includeRelations: {
            type: 'boolean',
            description: 'Include directed relations involving requested peerIds (default true)',
          },
          includeMvu: {
            type: 'boolean',
            description: 'Include current mvuMirror snapshot when true (default false)',
          },
          maxRowsPerTable: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_TABLE_ROWS,
            description: 'Maximum rows per requested table (default 50, max 100)',
          },
        },
      },
    },
  },
]);

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for non-cloneable properties
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function resolveCanonicalPeerId(ledger, rawPeerId) {
  if (!rawPeerId || typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';

  const peers = ledger?.peers || {};
  let candidateId = trimmed;

  if (!peers[candidateId]) {
    const byName = Object.values(peers).find(
      p => p && p.status !== 'merged' && (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
    );
    if (!byName) return trimmed;
    candidateId = byName.id;
  }

  let cur = candidateId;
  const visited = new Set();
  while (peers[cur]?.status === 'merged' && peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

function buildPeerMatchSet(ledger, canonicalPeerId, rawPeerId) {
  const matchIds = new Set();
  if (canonicalPeerId) matchIds.add(canonicalPeerId);
  if (rawPeerId) matchIds.add(rawPeerId);

  for (const peer of Object.values(ledger?.peers || {})) {
    if (!peer || typeof peer !== 'object') continue;
    if (peer.id === canonicalPeerId || resolveCanonicalPeerId(ledger, peer.id) === canonicalPeerId) {
      matchIds.add(peer.id);
    }
  }
  return matchIds;
}

function getPeerDisplayKeywords(ledger, peerIds = []) {
  const out = [];
  const peers = ledger?.peers || {};
  for (const pid of peerIds) {
    if (!pid) continue;
    out.push(pid);
    const p = peers[pid];
    if (p?.name) out.push(p.name);
    if (Array.isArray(p?.aliases)) out.push(...p.aliases);
  }
  return out;
}

function isPopulatedVectorStore(store) {
  if (!store || typeof store !== 'object') return false;
  if (Array.isArray(store)) return store.length > 0;
  if (store instanceof Map) return store.size > 0;
  return Object.keys(store).length > 0;
}

function computeLexicalScore(query, queryGrams, text, keywords = []) {
  if (!query) return 1;
  if (queryGrams.size > 0) {
    return scoreQueryOverlap(queryGrams, text, keywords);
  }
  const qLower = query.toLowerCase();
  const hay = `${text || ''} ${keywords.join(' ')}`.toLowerCase();
  return hay.includes(qLower) ? 0.5 : 0;
}

function matchesPeerInList(list, peerMatchSet) {
  if (!Array.isArray(list)) return false;
  return list.some(id => peerMatchSet.has(id));
}

function observationMatchesFilters(ledger, obs, { includeArchived, peerMatchSet, category, frame }) {
  if (!obs || typeof obs !== 'object') return false;
  if (!includeArchived && obs.archived === true) return false;
  if (category && obs.category !== category) return false;
  if (frame && (obs.frame || 'present') !== frame) return false;

  if (peerMatchSet) {
    const hitKnown = matchesPeerInList(obs.knownBy, peerMatchSet);
    const hitActors = matchesPeerInList(obs.actors, peerMatchSet);
    const hitPeers = matchesPeerInList(obs.peerIds, peerMatchSet);
    const hitClaims = Array.isArray(obs.claims) && obs.claims.some(c => peerMatchSet.has(resolveCanonicalPeerId(ledger, c?.speaker)));
    const hitQuotes = Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.some(q => peerMatchSet.has(resolveCanonicalPeerId(ledger, q?.speaker)));
    if (!hitKnown && !hitActors && !hitPeers && !hitClaims && !hitQuotes) return false;
  }

  return true;
}

function formatObservationHit(obs, score, sources) {
  return {
    type: 'observation',
    id: obs.id,
    score: Number(score.toFixed(4)),
    sources,
    sourceFloor: obs.sourceFloor ?? null,
    storyTime: obs.storyTime ?? '',
    frame: obs.frame || 'present',
    category: obs.category || 'event',
    visibility: obs.visibility || 'spoken',
    knownBy: deepClone(obs.knownBy || []),
    fact: obs.fact || '',
    claims: deepClone(obs.claims || []),
    verifiedQuotes: deepClone(obs.verifiedQuotes || []),
    priority: obs.priority || 'normal',
    pinned: Boolean(obs.pinned),
    archived: Boolean(obs.archived),
    ...(obs.epochId ? { epochId: obs.epochId } : {}),
  };
}

function formatThreadHit(th, score, sources) {
  return {
    type: 'thread',
    id: th.id,
    score: Number(score.toFixed(4)),
    sources,
    threadType: th.type || 'plot_mystery',
    title: th.title || '',
    detail: th.detail || '',
    status: th.status || 'open',
    involvedPeers: deepClone(th.involvedPeers || []),
    knownBy: deepClone(th.knownBy || []),
    triggerCues: deepClone(th.triggerCues || []),
    sourceFloor: th.sourceFloor ?? null,
    updatedFloor: th.updatedFloor ?? null,
  };
}

function formatRelationHit(rel, score, sources) {
  return {
    type: 'relation',
    id: rel.id,
    score: Number(score.toFixed(4)),
    sources,
    fromId: rel.fromId,
    toId: rel.toId,
    label: rel.label || '',
    surfaceAttitude: rel.surfaceAttitude || '',
    innerAttitude: rel.innerAttitude || '',
    emotionalArc: rel.emotionalArc || '',
    openKnots: deepClone(rel.openKnots || []),
    secretsWithheld: deepClone(rel.secretsWithheld || []),
    debtsAndPromises: deepClone(rel.debtsAndPromises || []),
    sourceFloor: rel.sourceFloor ?? null,
    updatedFloor: rel.updatedFloor ?? null,
  };
}

function formatCustomTableRowHit(tableId, schema, pkValue, row, score, sources) {
  return {
    type: 'customTableRow',
    id: `${tableId}::${pkValue}`,
    score: Number(score.toFixed(4)),
    sources,
    tableId,
    tableName: schema?.name || tableId,
    primaryKeyValue: pkValue,
    sourceFloor: row?.sourceFloor ?? null,
    row: deepClone(row),
  };
}

function buildSearchRecords(ledger, options) {
  const { includeArchived, peerMatchSet, category, frame, enabledTypes } = options;
  const eligibleRecords = new Map();
  const hasObsOnlyFilter = Boolean(category || frame);

  if (enabledTypes.has('observations')) {
    for (const obs of ledger?.observations || []) {
      if (!observationMatchesFilters(ledger, obs, { includeArchived, peerMatchSet, category, frame })) {
        continue;
      }
      const claimTexts = (obs.claims || []).map(c => (typeof c === 'string' ? c : (c?.claim || c?.text || c?.statement || ''))).join(' ');
      const quoteTexts = (obs.verifiedQuotes || []).map(q => q?.text || '').join(' ');
      const text = `${obs.fact || ''} ${claimTexts} ${quoteTexts} ${obs.storyTime || ''}`;
      const peerIds = [
        ...(obs.knownBy || []),
        ...(obs.claims || []).map(c => c?.speaker),
        ...(obs.verifiedQuotes || []).map(q => q?.speaker),
      ];
      const keywords = [obs.id, obs.category, obs.frame, ...getPeerDisplayKeywords(ledger, peerIds)];
      eligibleRecords.set(obs.id, {
        id: obs.id,
        recency: obs.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatObservationHit(obs, score, sources),
      });
    }
  }

  if (enabledTypes.has('threads') && !hasObsOnlyFilter) {
    for (const th of ledger?.threads || []) {
      if (!th || typeof th !== 'object') continue;
      if (peerMatchSet && !matchesPeerInList(th.involvedPeers, peerMatchSet) && !matchesPeerInList(th.knownBy, peerMatchSet)) {
        continue;
      }
      const text = `${th.title || ''} ${th.detail || ''}`;
      const keywords = [
        th.id,
        th.type,
        th.status,
        ...(th.triggerCues || []),
        ...getPeerDisplayKeywords(ledger, [...(th.involvedPeers || []), ...(th.knownBy || [])]),
      ];
      eligibleRecords.set(th.id, {
        id: th.id,
        recency: th.updatedFloor ?? th.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatThreadHit(th, score, sources),
      });
    }
  }

  if (enabledTypes.has('relations') && !hasObsOnlyFilter) {
    for (const rel of ledger?.relations || []) {
      if (!rel || typeof rel !== 'object') continue;
      if (peerMatchSet && !peerMatchSet.has(rel.fromId) && !peerMatchSet.has(rel.toId)) {
        continue;
      }
      const knotText = (rel.openKnots || []).map(k => k?.desc || '').join(' ');
      const text = `${rel.label || ''} ${rel.surfaceAttitude || ''} ${rel.innerAttitude || ''} ${rel.emotionalArc || ''} ${knotText} ${(rel.secretsWithheld || []).join(' ')} ${(rel.debtsAndPromises || []).join(' ')}`;
      const keywords = [rel.id, ...getPeerDisplayKeywords(ledger, [rel.fromId, rel.toId])];
      eligibleRecords.set(rel.id, {
        id: rel.id,
        recency: rel.updatedFloor ?? rel.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatRelationHit(rel, score, sources),
      });
    }
  }

  if (enabledTypes.has('customTables') && !hasObsOnlyFilter) {
    for (const [tableId, table] of Object.entries(ledger?.customTables || {})) {
      if (!table || !Array.isArray(table.rows)) continue;
      const schema = table.schema || { tableId, primaryKey: 'id' };
      const pk = schema.primaryKey || 'id';
      for (let i = 0; i < table.rows.length; i++) {
        const row = table.rows[i];
        if (!row || typeof row !== 'object') continue;
        if (peerMatchSet) {
          const hasPeerVal = Object.entries(row).some(([k, val]) => {
            if (ROW_META_KEYS.has(k)) return false;
            if (typeof val === 'string') return peerMatchSet.has(val);
            if (Array.isArray(val)) return val.some(v => typeof v === 'string' && peerMatchSet.has(v));
            return false;
          });
          if (!hasPeerVal) continue;
        }
        const pkValue = row[pk] !== undefined ? String(row[pk]) : `row_${i}`;
        const hitId = `${tableId}::${pkValue}`;
        const cellValues = Object.entries(row)
          .filter(([k]) => !ROW_META_KEYS.has(k))
          .map(([, val]) => (Array.isArray(val) ? val.join(' ') : String(val ?? '')));
        const text = `${schema.name || tableId} ${cellValues.join(' ')}`;
        const keywords = [tableId, schema.name || '', pkValue];
        eligibleRecords.set(hitId, {
          id: hitId,
          recency: row.sourceFloor ?? 0,
          text,
          keywords,
          format: (score, sources) => formatCustomTableRowHit(tableId, schema, pkValue, row, score, sources),
        });
      }
    }
  }

  return eligibleRecords;
}

function applyRerankResult(candidates, rerankRes) {
  if (!rerankRes || rerankRes.fallback === true) {
    return { candidates, applied: false };
  }

  let orderedItems = null;
  if (Array.isArray(rerankRes)) {
    orderedItems = rerankRes;
  } else if (Array.isArray(rerankRes.rankedIds)) {
    orderedItems = rerankRes.rankedIds;
  } else if (Array.isArray(rerankRes.ids)) {
    orderedItems = rerankRes.ids;
  } else if (Array.isArray(rerankRes.candidates)) {
    orderedItems = rerankRes.candidates;
  }

  if (!orderedItems || orderedItems.length === 0) {
    return { candidates, applied: false };
  }

  const byId = new Map(candidates.map(c => [c.id, c]));
  const seen = new Set();
  const reordered = [];

  for (const item of orderedItems) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id || seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    const entry = byId.get(id);
    if (typeof item === 'object' && Number.isFinite(item.score)) {
      entry.score = item.score;
    }
    if (!entry.sources.includes('decision_rerank')) {
      entry.sources = [...entry.sources, 'decision_rerank'];
    }
    reordered.push(entry);
  }

  for (const entry of candidates) {
    if (!seen.has(entry.id)) {
      reordered.push(entry);
    }
  }

  return { candidates: reordered, applied: true };
}

function executeListMemoryIndex(ledger, chat) {
  const epochs = (Array.isArray(ledger?.epochs) ? [...ledger.epochs] : [])
    .filter(ep => ep && typeof ep === 'object')
    .sort((a, b) => (a.startFloor ?? 0) - (b.startFloor ?? 0))
    .map(ep => ({
      id: ep.id,
      title: ep.title || '',
      startFloor: ep.startFloor ?? 0,
      endFloor: ep.endFloor ?? 0,
      summary: ep.summary || '',
      keyTurns: deepClone(ep.keyTurns || []),
      consequences: deepClone(ep.consequences || []),
      foldedCount: Array.isArray(ep.foldedObservationIds) ? ep.foldedObservationIds.length : 0,
    }));

  const dormantPeers = [];
  const activePeers = [];
  const deceasedPeers = [];

  for (const peer of Object.values(ledger?.peers || {})) {
    if (!peer || typeof peer !== 'object' || peer.status === 'merged') continue;
    const summaryObj = {
      id: peer.id,
      name: peer.name || peer.id,
      aliases: deepClone(peer.aliases || []),
      tier: peer.tier || 'transient',
      status: peer.status || 'active',
      lastSeenFloor: peer.lastSeenFloor ?? null,
      summary: peer.summary || '',
    };
    if (peer.status === 'dormant') dormantPeers.push(summaryObj);
    else if (peer.status === 'deceased') deceasedPeers.push(summaryObj);
    else activePeers.push(summaryObj);
  }

  const customTableSchemas = Object.entries(ledger?.customTables || {}).map(([tableId, table]) => {
    const schema = table?.schema || {};
    return {
      tableId: schema.tableId || tableId,
      name: schema.name || tableId,
      description: schema.description || '',
      primaryKey: schema.primaryKey || 'id',
      columns: deepClone(schema.columns || []),
      rowCount: Array.isArray(table?.rows) ? table.rows.length : 0,
    };
  });

  const relationCount = Array.isArray(ledger?.relations) ? ledger.relations.length : 0;
  const observations = Array.isArray(ledger?.observations) ? ledger.observations : [];
  const threads = Array.isArray(ledger?.threads) ? ledger.threads : [];

  const result = {
    waterline: {
      lastArchivedFloor: Number.isFinite(ledger?.lastArchivedFloor) ? ledger.lastArchivedFloor : -1,
      totalChatFloors: Array.isArray(chat) ? chat.length : 0,
    },
    epochs,
    dormantPeers,
    activePeers,
    deceasedPeers,
    customTableSchemas,
    relationCount,
    counts: {
      observationsActive: observations.filter(o => o && !o.archived).length,
      observationsArchived: observations.filter(o => o && o.archived === true).length,
      threadsTotal: threads.length,
      threadsOpen: threads.filter(t => t && (t.status === 'open' || t.status === 'armed')).length,
      relations: relationCount,
      peersActive: activePeers.length,
      peersDormant: dormantPeers.length,
      peersDeceased: deceasedPeers.length,
    },
  };

  return {
    result,
    summary: {
      ok: true,
      epochs: epochs.length,
      dormantPeers: dormantPeers.length,
      customTables: customTableSchemas.length,
      relationCount,
    },
  };
}

async function executeSearchLedger(ledger, args, { embeddingRecall, decisionRouter }) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  const includeArchived = args?.includeArchived === true;
  const rawPeerId = typeof args?.peerId === 'string' ? args.peerId.trim() : '';
  const canonicalPeerId = rawPeerId ? resolveCanonicalPeerId(ledger, rawPeerId) : '';
  const peerMatchSet = canonicalPeerId ? buildPeerMatchSet(ledger, canonicalPeerId, rawPeerId) : null;
  const category = typeof args?.category === 'string' ? args.category.trim() : '';
  const frame = typeof args?.frame === 'string' ? args.frame.trim() : '';
  const limit = clampInt(args?.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);

  const requestedTypes = Array.isArray(args?.types) && args.types.length > 0
    ? args.types.filter(t => ALL_SEARCH_TYPES.includes(t))
    : ALL_SEARCH_TYPES;
  const enabledTypes = new Set(requestedTypes);

  const eligibleRecords = buildSearchRecords(ledger, {
    includeArchived,
    peerMatchSet,
    category,
    frame,
    enabledTypes,
  });

  const queryGrams = extractSearchGrams(query);
  const candidateMap = new Map();

  for (const rec of eligibleRecords.values()) {
    const score = computeLexicalScore(query, queryGrams, rec.text, rec.keywords);
    if (!query || score > 0) {
      candidateMap.set(rec.id, {
        id: rec.id,
        score,
        recency: rec.recency,
        sources: query ? ['lexical'] : ['filter'],
        rec,
      });
    }
  }

  let usedEmbeddingRecall = false;
  if (
    query &&
    embeddingRecall &&
    typeof embeddingRecall.isEnabled === 'function' &&
    embeddingRecall.isEnabled() &&
    typeof embeddingRecall.searchTopK === 'function' &&
    isPopulatedVectorStore(ledger?.embeddingIndex)
  ) {
    try {
      const rawSemantic = await embeddingRecall.searchTopK(query, ledger.embeddingIndex, { topK: limit });
      const semanticHits = Array.isArray(rawSemantic)
        ? rawSemantic
        : (Array.isArray(rawSemantic?.hits) ? rawSemantic.hits : []);
      usedEmbeddingRecall = true;

      for (const hit of semanticHits) {
        if (!hit || typeof hit !== 'object') continue;
        const hitId = hit.id ?? hit.itemId ?? hit.key;
        if (!hitId || !eligibleRecords.has(hitId)) continue;
        const semScore = Number.isFinite(Number(hit.score ?? hit.similarity))
          ? Number(hit.score ?? hit.similarity)
          : 0.5;
        const existing = candidateMap.get(hitId);
        if (existing) {
          existing.score += semScore * 2.0;
          if (!existing.sources.includes('embedding')) {
            existing.sources = [...existing.sources, 'embedding'];
          }
        } else {
          const rec = eligibleRecords.get(hitId);
          candidateMap.set(hitId, {
            id: hitId,
            score: semScore * 2.0,
            recency: rec.recency,
            sources: ['embedding'],
            rec,
          });
        }
      }
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      // Degrade gracefully to lexical results if embedding recall throws
    }
  }

  let sortedCandidates = Array.from(candidateMap.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.recency ?? 0) - (a.recency ?? 0);
  });

  let usedDecisionRerank = false;
  if (
    sortedCandidates.length > 0 &&
    decisionRouter &&
    typeof decisionRouter.isEnabled === 'function' &&
    decisionRouter.isEnabled() &&
    typeof decisionRouter.rerankArchived === 'function'
  ) {
    try {
      const snapshot = sortedCandidates.slice(0, MAX_SEARCH_LIMIT).map(c => c.rec.format(c.score, c.sources));
      const rerankRes = await decisionRouter.rerankArchived({
        queryText: query,
        candidates: snapshot,
      });
      const reranked = applyRerankResult(sortedCandidates, rerankRes);
      sortedCandidates = reranked.candidates;
      usedDecisionRerank = reranked.applied;
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      // Degrade gracefully if decision router throws
    }
  }

  const hits = sortedCandidates.slice(0, limit).map(c => c.rec.format(c.score, c.sources));

  const result = {
    query,
    includeArchived,
    filters: {
      peerId: canonicalPeerId || null,
      category: category || null,
      frame: frame || null,
      types: Array.from(enabledTypes),
    },
    totalMatches: sortedCandidates.length,
    usedEmbeddingRecall,
    usedDecisionRerank,
    hits,
  };

  return {
    result,
    summary: {
      ok: true,
      totalMatches: sortedCandidates.length,
      returnedHits: hits.length,
      usedEmbeddingRecall,
      usedDecisionRerank,
    },
  };
}

function readRawFloorSlice(chat, startFloor, endFloor) {
  const rows = [];
  for (let floor = startFloor; floor <= endFloor; floor++) {
    const msg = chat[floor];
    if (!msg || msg.is_system === true) continue;
    const isUser = Boolean(msg.is_user);
    const name = msg.name || (isUser ? 'User' : 'Char');
    const activeSwipe = Array.isArray(msg.swipes) ? msg.swipes[msg.swipe_id ?? 0] : undefined;
    const rawText = String(msg.mes ?? activeSwipe ?? msg.text ?? '');
    rows.push({
      floor,
      name,
      isUser,
      text: rawText,
      rawLength: rawText.length,
    });
  }
  return rows;
}

function executeReadRawFloors(chat, args, { nativeRegex, cleanerOptions }) {
  const cleaned = args?.cleaned !== false;
  if (!Array.isArray(chat) || chat.length === 0) {
    const result = {
      startFloor: 0,
      endFloor: -1,
      cleaned,
      truncatedToMaxFloors: false,
      truncatedToMaxChars: false,
      totalChars: 0,
      floors: [],
    };
    return {
      result,
      summary: { ok: true, floorCount: 0, totalChars: 0, cleaned, truncatedToMaxFloors: false, truncatedToMaxChars: false },
    };
  }

  const maxChatFloor = chat.length - 1;
  const reqStart = Number.isFinite(Number(args?.startFloor)) ? Math.trunc(Number(args.startFloor)) : 0;
  const reqEnd =
    args?.endFloor !== undefined && args?.endFloor !== null && Number.isFinite(Number(args.endFloor))
      ? Math.trunc(Number(args.endFloor))
      : reqStart;

  if (reqStart > maxChatFloor || reqEnd < 0 || reqEnd < reqStart) {
    const result = {
      startFloor: Math.max(0, reqStart),
      endFloor: Math.min(maxChatFloor, reqEnd),
      cleaned,
      truncatedToMaxFloors: false,
      truncatedToMaxChars: false,
      totalChars: 0,
      floors: [],
    };
    return {
      result,
      summary: { ok: true, floorCount: 0, totalChars: 0, cleaned, truncatedToMaxFloors: false, truncatedToMaxChars: false },
    };
  }

  const clampedStart = Math.max(0, Math.min(maxChatFloor, reqStart));
  const clampedEnd = Math.max(0, Math.min(maxChatFloor, reqEnd));
  const requestedSpan = clampedEnd - clampedStart + 1;
  const truncatedToMaxFloors = requestedSpan > MAX_FLOORS_PER_CALL;
  const effectiveEnd = truncatedToMaxFloors ? clampedStart + MAX_FLOORS_PER_CALL - 1 : clampedEnd;

  const collected = cleaned
    ? cleanChatRange(chat, clampedStart, effectiveEnd, {
      ...(cleanerOptions && typeof cleanerOptions === 'object' ? cleanerOptions : {}),
      ...(nativeRegex ? { nativeRegex } : {}),
    })
    : readRawFloorSlice(chat, clampedStart, effectiveEnd);

  const floors = [];
  let totalChars = 0;
  let truncatedToMaxChars = false;

  for (const row of collected) {
    const remaining = MAX_TOTAL_TEXT_CHARS - totalChars;
    if (remaining <= 0) {
      truncatedToMaxChars = true;
      break;
    }
    if (row.text.length <= remaining) {
      floors.push({ ...row });
      totalChars += row.text.length;
    } else {
      floors.push({
        ...row,
        text: row.text.slice(0, remaining),
        truncated: true,
      });
      totalChars += remaining;
      truncatedToMaxChars = true;
      break;
    }
  }

  const result = {
    startFloor: clampedStart,
    endFloor: effectiveEnd,
    cleaned,
    truncatedToMaxFloors,
    truncatedToMaxChars,
    totalChars,
    floors,
  };

  return {
    result,
    summary: {
      ok: true,
      floorCount: floors.length,
      totalChars,
      cleaned,
      truncatedToMaxFloors,
      truncatedToMaxChars,
    },
  };
}

function executeInspectEntitiesAndTables(ledger, args, { mvuMirror }) {
  const rawPeerIds = Array.isArray(args?.peerIds) ? args.peerIds : [];
  const rawTableIds = Array.isArray(args?.tableIds) ? args.tableIds : [];
  const includeRelations = args?.includeRelations !== false;
  const includeMvu = args?.includeMvu === true;
  const maxRowsPerTable = clampInt(args?.maxRowsPerTable, DEFAULT_MAX_TABLE_ROWS, 1, MAX_TABLE_ROWS);

  const peers = [];
  const missingPeerIds = [];
  const resolvedPeerIdSet = new Set();

  for (const rawId of rawPeerIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const canonicalId = resolveCanonicalPeerId(ledger, rawId);
    const peerObj = ledger?.peers?.[canonicalId];
    if (!peerObj) {
      missingPeerIds.push(rawId);
      continue;
    }
    if (!resolvedPeerIdSet.has(canonicalId)) {
      resolvedPeerIdSet.add(canonicalId);
      peers.push(deepClone(peerObj));
    }
  }

  const relations = [];
  if (includeRelations && resolvedPeerIdSet.size > 0) {
    for (const rel of ledger?.relations || []) {
      if (!rel || typeof rel !== 'object') continue;
      const fromId = resolveCanonicalPeerId(ledger, rel.fromId);
      const toId = resolveCanonicalPeerId(ledger, rel.toId);
      if (resolvedPeerIdSet.has(fromId) || resolvedPeerIdSet.has(toId)) {
        relations.push(deepClone(rel));
      }
    }
  }

  const tables = {};
  const missingTableIds = [];
  for (const rawTid of rawTableIds) {
    if (typeof rawTid !== 'string' || !rawTid.trim()) continue;
    const tid = rawTid.trim();
    const table = ledger?.customTables?.[tid];
    if (!table) {
      missingTableIds.push(tid);
      continue;
    }
    const allRows = Array.isArray(table.rows) ? table.rows : [];
    tables[tid] = {
      tableId: tid,
      schema: deepClone(table.schema || {}),
      totalRows: allRows.length,
      truncated: allRows.length > maxRowsPerTable,
      rows: deepClone(allRows.slice(0, maxRowsPerTable)),
    };
  }

  const result = {
    peers,
    missingPeerIds,
    relations,
    tables,
    missingTableIds,
    ...(includeMvu ? { mvuMirror: deepClone(mvuMirror ?? ledger?.mvuMirror ?? null) } : {}),
  };

  return {
    result,
    summary: {
      ok: true,
      peerCount: peers.length,
      relationCount: relations.length,
      tableCount: Object.keys(tables).length,
      includedMvu: includeMvu,
    },
  };
}

function normalizeToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    return { ok: true, args: {} };
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Tool arguments JSON must decode to an object' };
      }
      return { ok: true, args: parsed };
    } catch (err) {
      return { ok: false, error: `Invalid tool arguments JSON: ${err?.message || String(err)}` };
    }
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, args: deepClone(rawArgs) };
  }
  return { ok: false, error: 'Tool arguments must be an object or JSON string' };
}

function emitTrace(onToolCall, trace) {
  if (typeof onToolCall !== 'function') return;
  try {
    const maybePromise = onToolCall(trace);
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Trace listener errors never break tool execution
  }
}

/**
 * Creates the unified 4 read-only memory recall tools bound to the provided ledger and chat.
 *
 * @param {object} params
 * @param {object} params.ledger
 * @param {Array<object>} [params.chat]
 * @param {object} [params.nativeRegex]
 * @param {object} [params.cleanerOptions]
 * @param {object} [params.mvuMirror]
 * @param {{ isEnabled: Function, searchTopK: Function }} [params.embeddingRecall]
 * @param {{ isEnabled: Function, rerankArchived: Function }} [params.decisionRouter]
 * @param {Function} [params.onToolCall]
 * @returns {{ definitions: ReadonlyArray<object>, executeTool: (name: string, args?: object|string) => Promise<string> }}
 */
export function createReadTools({
  ledger,
  chat = [],
  nativeRegex,
  cleanerOptions,
  mvuMirror,
  embeddingRecall,
  decisionRouter,
  onToolCall,
} = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const safeChat = Array.isArray(chat) ? chat : [];

  const handlers = {
    list_memory_index: async () => executeListMemoryIndex(safeLedger, safeChat),
    search_ledger: async args => executeSearchLedger(safeLedger, args, { embeddingRecall, decisionRouter }),
    read_raw_floors: async args => executeReadRawFloors(safeChat, args, { nativeRegex, cleanerOptions }),
    inspect_entities_and_tables: async args => executeInspectEntitiesAndTables(safeLedger, args, { mvuMirror }),
  };

  async function executeTool(name, rawArgs = {}) {
    const t0 = performance.now();
    const parsed = normalizeToolArgs(rawArgs);
    const traceArgs = parsed.ok ? parsed.args : rawArgs;

    if (!parsed.ok) {
      const errPayload = { error: parsed.error };
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: parsed.error },
      });
      return JSON.stringify(errPayload);
    }

    const handler = typeof name === 'string' && Object.prototype.hasOwnProperty.call(handlers, name)
      ? handlers[name]
      : null;

    if (!handler) {
      const errorMsg = `Unknown read tool: ${String(name)}`;
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: errorMsg },
      });
      return JSON.stringify({ error: errorMsg });
    }

    try {
      const { result, summary } = await handler(parsed.args);
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: summary,
      });
      return JSON.stringify(result);
    } catch (err) {
      const errorMsg = err?.message || String(err);
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: errorMsg },
      });
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      return JSON.stringify({ error: errorMsg });
    }
  }

  return {
    definitions: READ_TOOL_DEFINITIONS,
    executeTool,
  };
}
