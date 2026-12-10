/**
 * ArcLedger v2 Ledger Store, Waterline, P0 Field Locks, Multi-NPC Graph & Custom Tables
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import {
  computeFingerprint,
  changeRatioAgainstFingerprint,
  fnv1aHash,
  generateShortUid,
} from './message-key.js';

const NON_PRESENT_FRAMES = new Set(['flashback', 'dream', 'hypothetical', 'ooc']);
const VALID_PEER_STATUSES = new Set(['active', 'dormant', 'deceased', 'merged']);
const TIER_RANK = { transient: 0, recurring: 1, core: 2 };
const ROW_META_KEYS = new Set(['sourceFloor', 'updatedFloor', 'lockedFields', 'fieldLockFloors', 'userLocked', 'updatedAt', '_fieldBackups']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for any non-structured-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(value));
}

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

function ensureLockedFields(entity) {
  if (!Array.isArray(entity.lockedFields)) entity.lockedFields = [];
  if (!entity.fieldLockFloors || typeof entity.fieldLockFloors !== 'object') {
    entity.fieldLockFloors = {};
  }
  return entity.lockedFields;
}

function isFieldLocked(entity, field) {
  if (!entity) return false;
  if (entity.userLocked === true) return true;
  return Array.isArray(entity.lockedFields) && entity.lockedFields.includes(field);
}

function hasAnyLock(entity) {
  if (!entity) return false;
  return Boolean(entity.userLocked) || (Array.isArray(entity.lockedFields) && entity.lockedFields.length > 0);
}

function pruneFloorBoundFieldLocks(entity, cutoff) {
  if (!entity || !entity.fieldLockFloors || typeof entity.fieldLockFloors !== 'object') return;
  for (const [field, lockFloor] of Object.entries(entity.fieldLockFloors)) {
    if (lockFloor !== null && lockFloor !== undefined && lockFloor >= cutoff) {
      entity.lockedFields = (entity.lockedFields || []).filter(x => x !== field);
      delete entity.fieldLockFloors[field];
    }
  }
}

function hasGlobalFieldLock(entity, field) {
  if (!entity || !Array.isArray(entity.lockedFields) || !entity.lockedFields.includes(field)) return false;
  const lockFloor = entity.fieldLockFloors?.[field];
  return lockFloor === null || lockFloor === undefined;
}

function applyUnlockedFields(target, patch, allowedFields) {
  if (!target || target.userLocked === true || !patch || typeof patch !== 'object') return false;
  let changed = false;
  for (const field of allowedFields) {
    if (patch[field] === undefined) continue;
    if (isFieldLocked(target, field)) continue;
    target[field] = patch[field];
    changed = true;
  }
  return changed;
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

function redirectPeerIdList(ledger, list) {
  if (!Array.isArray(list)) return [];
  return dedupeStrings(list.map(id => resolveCanonicalPeerId(ledger, id)));
}

function normalizeFingerprintInput(fp) {
  if (!fp) return null;
  if (typeof fp === 'string') return computeFingerprint(fp);
  if (typeof fp === 'object') return deepClone(fp);
  return null;
}

/**
 * Compares a stored floor fingerprint against current cleaned floor text.
 * Accepts:
 *  - computeFingerprint(cleanText) objects ({ h, n, t?, mh? })
 *  - Pre-flight Ruling 2 objects ({ len, text?, sig? })
 *  - Test fingerprints ({ len, hash })
 */
function isFingerprintChanged(fp, cleanText) {
  if (!fp || typeof fp !== 'object') return false;
  const cur = String(cleanText ?? '');

  // Native src/message-key.js computeFingerprint shape: { h, n, t?, mh? }
  if (typeof fp.t === 'string' || typeof fp.mh === 'string' || typeof fp.h === 'string') {
    return changeRatioAgainstFingerprint(fp, cur) > 0.001;
  }

  // Ruling 2 shape: { len, text?, sig? }
  if (typeof fp.text === 'string' || typeof fp.sig === 'string' || Array.isArray(fp.sig)) {
    const encodedSig = Array.isArray(fp.sig)
      ? fp.sig.map(v => Number(v).toString(36)).join(',')
      : (typeof fp.sig === 'string' ? fp.sig : undefined);
    const adapted = {
      h: fp.hash,
      n: fp.len,
      t: typeof fp.text === 'string' ? fp.text : undefined,
      mh: encodedSig,
    };
    return changeRatioAgainstFingerprint(adapted, cur) > 0.001;
  }

  // Lightweight test fingerprint shape: { len, hash }
  if (fp.hash !== undefined || fp.len !== undefined) {
    const hashDiff = fp.hash !== undefined && fp.hash !== fnv1aHash(cur);
    const lenDiff = fp.len !== undefined && fp.len !== cur.length;
    return hashDiff || lenDiff;
  }

  return false;
}

function normalizeThreadStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return 'open';
  if (s === 'open' || s === 'armed' || s === 'dormant' || s === 'resolved' || s === 'dropped') return s;
  if (['active', 'pending', 'ongoing', 'in_progress', 'unresolved'].includes(s)) return 'open';
  if (['ready', 'triggered', 'imminent'].includes(s)) return 'armed';
  if (['paused', 'inactive'].includes(s)) return 'dormant';
  if (['closed', 'done', 'completed', 'settled'].includes(s)) return 'resolved';
  if (['cancelled', 'canceled', 'abandoned'].includes(s)) return 'dropped';
  return 'open';
}

function normalizeKnots(rawKnots, floorNum) {
  if (!Array.isArray(rawKnots)) return [];
  const out = [];
  for (const k of rawKnots) {
    if (typeof k === 'string') {
      const desc = k.trim();
      if (!desc) continue;
      out.push({
        id: generateShortUid('knot'),
        desc,
        intensity: 'medium',
        sinceFloor: floorNum,
        status: 'open',
        userLocked: false,
      });
      continue;
    }
    if (!k || typeof k !== 'object') continue;
    out.push({
      id: k.id || generateShortUid('knot'),
      desc: k.desc ?? '',
      intensity: k.intensity || 'medium',
      sinceFloor: k.sinceFloor !== undefined ? k.sinceFloor : floorNum,
      status: k.status || 'open',
      ...(k.resolvedFloor !== undefined ? { resolvedFloor: k.resolvedFloor } : {}),
      userLocked: Boolean(k.userLocked),
    });
  }
  return out;
}

function normalizeHabits(rawHabits, floorNum) {
  if (!Array.isArray(rawHabits)) return [];
  return rawHabits
    .filter(h => h && typeof h === 'object')
    .map(h => ({
      id: h.id || generateShortUid('hab'),
      cue: h.cue ?? '',
      behavior: h.behavior ?? '',
      evidenceFloors: Array.isArray(h.evidenceFloors)
        ? [...new Set(h.evidenceFloors.filter(Number.isFinite))].sort((a, b) => a - b)
        : (floorNum != null ? [floorNum] : []),
      cooldownFloors: Number.isFinite(h.cooldownFloors) ? h.cooldownFloors : 8,
      lastTriggeredFloor: h.lastTriggeredFloor !== undefined ? h.lastTriggeredFloor : floorNum,
      userLocked: Boolean(h.userLocked),
    }));
}

function normalizeEpistemicNotes(rawNotes, floorNum) {
  if (!Array.isArray(rawNotes)) return [];
  return rawNotes
    .filter(n => n != null)
    .map(n => {
      if (typeof n === 'string') {
        return {
          id: generateShortUid('epn'),
          text: n,
          sourceFloor: floorNum,
          userLocked: false,
        };
      }
      return {
        id: n.id || generateShortUid('epn'),
        text: n.text ?? n.note ?? '',
        sourceFloor: n.sourceFloor !== undefined ? n.sourceFloor : floorNum,
        userLocked: Boolean(n.userLocked),
      };
    });
}

function mergeKnotsWithInertia(existingKnots, incomingKnots, floorNum) {
  if (!Array.isArray(existingKnots)) existingKnots = [];
  if (!Array.isArray(incomingKnots) || incomingKnots.length === 0) return existingKnots;

  for (const item of incomingKnots) {
    const raw = typeof item === 'string'
      ? (item.trim() ? { desc: item.trim(), status: 'open', intensity: 'medium' } : null)
      : item;
    if (!raw || typeof raw !== 'object') continue;
    const existing = existingKnots.find(
      k => k && typeof k === 'object' && ((raw.id && k.id === raw.id) || (!raw.id && raw.desc && k.desc === raw.desc)),
    );
    if (existing) {
      if (existing.userLocked === true) continue;
      if (raw.desc !== undefined) existing.desc = raw.desc;
      if (raw.intensity !== undefined) existing.intensity = raw.intensity;
      if (raw.status === 'resolved' || raw.status === 'dropped') {
        existing.status = raw.status;
        existing.resolvedFloor = raw.resolvedFloor !== undefined ? raw.resolvedFloor : floorNum;
      } else if (raw.status !== undefined && existing.status !== 'open') {
        existing.status = raw.status;
      }
    } else {
      existingKnots.push({
        id: raw.id || generateShortUid('knot'),
        desc: raw.desc ?? '',
        intensity: raw.intensity || 'medium',
        sinceFloor: raw.sinceFloor !== undefined ? raw.sinceFloor : floorNum,
        status: raw.status || 'open',
        ...(raw.resolvedFloor !== undefined ? { resolvedFloor: raw.resolvedFloor } : {}),
        userLocked: Boolean(raw.userLocked),
      });
    }
  }
  return existingKnots;
}

function mergeHabits(existingHabits, incomingHabits, floorNum) {
  if (!Array.isArray(existingHabits)) existingHabits = [];
  if (!Array.isArray(incomingHabits) || incomingHabits.length === 0) return existingHabits;

  for (const raw of incomingHabits) {
    if (!raw || typeof raw !== 'object') continue;
    const existing = existingHabits.find(
      h => (raw.id && h.id === raw.id) || (!raw.id && raw.cue && h.cue === raw.cue),
    );
    if (existing) {
      if (existing.userLocked === true) continue;
      if (raw.cue !== undefined) existing.cue = raw.cue;
      if (raw.behavior !== undefined) existing.behavior = raw.behavior;
      if (Number.isFinite(raw.cooldownFloors)) existing.cooldownFloors = raw.cooldownFloors;
      if (raw.lastTriggeredFloor !== undefined && Number.isFinite(Number(raw.lastTriggeredFloor))) {
        existing.lastTriggeredFloor = Math.max(existing.lastTriggeredFloor ?? -1, Math.floor(Number(raw.lastTriggeredFloor)));
      }
      const mergedFloors = new Set(Array.isArray(existing.evidenceFloors) ? existing.evidenceFloors : []);
      if (Array.isArray(raw.evidenceFloors)) {
        for (const f of raw.evidenceFloors) if (Number.isFinite(f)) mergedFloors.add(f);
      } else if (Number.isFinite(floorNum)) {
        mergedFloors.add(floorNum);
      }
      existing.evidenceFloors = [...mergedFloors].sort((a, b) => a - b);
    } else {
      existingHabits.push(...normalizeHabits([raw], floorNum));
    }
  }
  return existingHabits;
}

function mergeEpistemicNotes(existingNotes, incomingNotes, floorNum) {
  if (!Array.isArray(existingNotes)) existingNotes = [];
  const normalized = normalizeEpistemicNotes(incomingNotes, floorNum);
  for (const note of normalized) {
    if (!note.text) continue;
    const exists = existingNotes.find(e => (note.id && e.id === note.id) || e.text === note.text);
    if (!exists) existingNotes.push(note);
  }
  return existingNotes;
}

function upsertRelationInternal(ledger, rawRel, floorNum) {
  if (!rawRel || typeof rawRel !== 'object') return;
  const fromId = resolveCanonicalPeerId(ledger, rawRel.fromId);
  const toId = resolveCanonicalPeerId(ledger, rawRel.toId);
  if (!fromId || !toId || fromId === toId) return;

  let existing = ledger.relations.find(
    r => (rawRel.id && r.id === rawRel.id) || (r.fromId === fromId && r.toId === toId),
  );

  if (!existing) {
    const rel = {
      id: rawRel.id || `rel_${fromId}_to_${toId}`,
      fromId,
      toId,
      label: rawRel.label || '',
      surfaceAttitude: rawRel.surfaceAttitude || '',
      innerAttitude: rawRel.innerAttitude || '',
      emotionalArc: rawRel.emotionalArc || '',
      attitudeHistory: Array.isArray(rawRel.attitudeHistory) ? deepClone(rawRel.attitudeHistory) : [],
      openKnots: normalizeKnots(rawRel.openKnots, floorNum),
      secretsWithheld: dedupeStrings(rawRel.secretsWithheld),
      debtsAndPromises: dedupeStrings(rawRel.debtsAndPromises),
      sharedHabits: normalizeHabits(rawRel.sharedHabits, floorNum),
      sourceFloor: rawRel.sourceFloor !== undefined ? rawRel.sourceFloor : floorNum,
      updatedFloor: floorNum,
      lockedFields: Array.isArray(rawRel.lockedFields) ? dedupeStrings(rawRel.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawRel.userLocked),
    };
    ledger.relations.push(rel);
    return;
  }

  if (existing.userLocked === true) return;

  const prevSurface = String(existing.surfaceAttitude || '').trim();
  const prevInner = String(existing.innerAttitude || '').trim();
  const prevFloor = existing.updatedFloor ?? existing.sourceFloor ?? 0;

  applyUnlockedFields(existing, rawRel, ['label', 'surfaceAttitude', 'innerAttitude', 'emotionalArc']);

  const nextSurface = String(existing.surfaceAttitude || '').trim();
  const nextInner = String(existing.innerAttitude || '').trim();
  if ((prevSurface || prevInner) && (nextSurface !== prevSurface || nextInner !== prevInner)) {
    if (!Array.isArray(existing.attitudeHistory)) existing.attitudeHistory = [];
    const lastHist = existing.attitudeHistory[existing.attitudeHistory.length - 1];
    if (!lastHist || lastHist.surfaceAttitude !== prevSurface || lastHist.innerAttitude !== prevInner) {
      existing.attitudeHistory.push({
        floor: prevFloor,
        surfaceAttitude: prevSurface,
        innerAttitude: prevInner,
      });
      if (existing.attitudeHistory.length > 20) {
        existing.attitudeHistory.splice(0, existing.attitudeHistory.length - 20);
      }
    }
  }
  if (!isFieldLocked(existing, 'secretsWithheld') && Array.isArray(rawRel.secretsWithheld)) {
    existing.secretsWithheld = dedupeStrings([...(existing.secretsWithheld || []), ...rawRel.secretsWithheld]);
  }
  if (!isFieldLocked(existing, 'debtsAndPromises') && Array.isArray(rawRel.debtsAndPromises)) {
    existing.debtsAndPromises = dedupeStrings([...(existing.debtsAndPromises || []), ...rawRel.debtsAndPromises]);
  }
  if (!isFieldLocked(existing, 'openKnots') && Array.isArray(rawRel.openKnots)) {
    existing.openKnots = mergeKnotsWithInertia(existing.openKnots, rawRel.openKnots, floorNum);
  }
  if (!isFieldLocked(existing, 'sharedHabits') && Array.isArray(rawRel.sharedHabits)) {
    existing.sharedHabits = mergeHabits(existing.sharedHabits, rawRel.sharedHabits, floorNum);
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function upsertThreadInternal(ledger, rawThread, floorNum) {
  if (!rawThread || typeof rawThread !== 'object') return;
  const id = rawThread.id || generateShortUid('th');
  const existing = ledger.threads.find(t => t.id === id);

  if (!existing) {
    ledger.threads.push({
      id,
      type: rawThread.type || 'plot_mystery',
      title: rawThread.title || '',
      detail: rawThread.detail || '',
      involvedPeers: redirectPeerIdList(ledger, rawThread.involvedPeers),
      knownBy: redirectPeerIdList(ledger, rawThread.knownBy || ['user']),
      triggerCues: dedupeStrings(rawThread.triggerCues),
      status: normalizeThreadStatus(rawThread.status),
      createdFloor: rawThread.createdFloor !== undefined ? rawThread.createdFloor : floorNum,
      sourceFloor: rawThread.sourceFloor !== undefined ? rawThread.sourceFloor : floorNum,
      updatedFloor: rawThread.updatedFloor !== undefined ? rawThread.updatedFloor : floorNum,
      ...(rawThread.resolvedFloor !== undefined ? { resolvedFloor: rawThread.resolvedFloor } : {}),
      lockedFields: Array.isArray(rawThread.lockedFields) ? dedupeStrings(rawThread.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawThread.userLocked),
    });
    return;
  }

  if (existing.userLocked === true) return;

  const normalizedPatch = {
    ...rawThread,
    ...(rawThread.status !== undefined ? { status: normalizeThreadStatus(rawThread.status) } : {}),
  };
  applyUnlockedFields(existing, normalizedPatch, ['type', 'title', 'detail', 'status']);
  if (!isFieldLocked(existing, 'involvedPeers') && Array.isArray(rawThread.involvedPeers)) {
    existing.involvedPeers = redirectPeerIdList(ledger, [...(existing.involvedPeers || []), ...rawThread.involvedPeers]);
  }
  if (!isFieldLocked(existing, 'knownBy') && Array.isArray(rawThread.knownBy)) {
    existing.knownBy = redirectPeerIdList(ledger, [...(existing.knownBy || []), ...rawThread.knownBy]);
  }
  if (!isFieldLocked(existing, 'triggerCues') && Array.isArray(rawThread.triggerCues)) {
    existing.triggerCues = dedupeStrings([...(existing.triggerCues || []), ...rawThread.triggerCues]);
  }
  if (rawThread.status === 'resolved' && !isFieldLocked(existing, 'status')) {
    existing.resolvedFloor = rawThread.resolvedFloor !== undefined ? rawThread.resolvedFloor : floorNum;
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function upsertWorldCollectionEntry(collection, rawEntry, allowedFields, floorNum) {
  if (!rawEntry || typeof rawEntry !== 'object') return;
  if (rawEntry.frame && rawEntry.frame !== 'present') return;
  const id = rawEntry.id || generateShortUid('w');
  const existing = collection.find(item => (rawEntry.id && item.id === rawEntry.id) || (!rawEntry.id && rawEntry.name && item.name === rawEntry.name));
  if (!existing) {
    const entry = {
      id,
      sourceFloor: rawEntry.sourceFloor !== undefined ? rawEntry.sourceFloor : floorNum,
      updatedFloor: floorNum,
      lockedFields: Array.isArray(rawEntry.lockedFields) ? dedupeStrings(rawEntry.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawEntry.userLocked),
    };
    for (const f of allowedFields) {
      if (rawEntry[f] !== undefined) entry[f] = deepClone(rawEntry[f]);
    }
    collection.push(entry);
    return;
  }
  if (existing.userLocked === true) return;
  applyUnlockedFields(existing, rawEntry, allowedFields);
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function peerHasOpenKnotOrActiveThread(ledger, peerId) {
  for (const rel of ledger.relations || []) {
    if (rel.fromId !== peerId && rel.toId !== peerId) continue;
    if (Array.isArray(rel.openKnots) && rel.openKnots.some(k => k && k.status === 'open')) {
      return true;
    }
  }
  for (const thread of ledger.threads || []) {
    if (thread.status !== 'open' && thread.status !== 'armed') continue;
    if (Array.isArray(thread.involvedPeers) && thread.involvedPeers.includes(peerId)) {
      return true;
    }
  }
  return false;
}

function evaluatePeerPromotions(ledger) {
  const promoted = [];
  const highPriorityPeers = new Set();
  for (const obs of ledger.observations || []) {
    if (obs.priority === 'high' && Array.isArray(obs.knownBy)) {
      for (const pid of obs.knownBy) highPriorityPeers.add(pid);
    }
  }
  const activeThreadPeers = new Set();
  for (const thread of ledger.threads || []) {
    if ((thread.status === 'open' || thread.status === 'armed') && Array.isArray(thread.involvedPeers)) {
      for (const pid of thread.involvedPeers) activeThreadPeers.add(pid);
    }
  }

  for (const peer of Object.values(ledger.peers || {})) {
    if (!peer || peer.status === 'merged' || peer.status === 'deceased') continue;
    if (peer.userLocked === true || isFieldLocked(peer, 'tier')) continue;

    if (peer.tier === 'transient') {
      const shouldPromoteToRecurring =
        (peer.interactionCount || 0) >= 2 ||
        highPriorityPeers.has(peer.id) ||
        activeThreadPeers.has(peer.id);
      if (shouldPromoteToRecurring) {
        peer.tier = 'recurring';
        promoted.push(peer.id);
      }
    }

    if (peer.tier === 'recurring') {
      let openKnotCount = 0;
      let hasHighTensionKnot = false;
      for (const rel of ledger.relations || []) {
        if (rel.fromId !== peer.id && rel.toId !== peer.id) continue;
        for (const k of rel.openKnots || []) {
          if (k && k.status === 'open') {
            openKnotCount++;
            if (k.intensity === 'high') hasHighTensionKnot = true;
          }
        }
      }
      const shouldPromoteToCore =
        openKnotCount >= 2 ||
        (hasHighTensionKnot && (peer.interactionCount || 0) >= 3);
      if (shouldPromoteToCore) {
        peer.tier = 'core';
        if (!promoted.includes(peer.id)) promoted.push(peer.id);
      }
    }
  }
  return promoted;
}

function wakePeerIfDormant(ledger, peerId, floorNum) {
  const canonicalId = resolveCanonicalPeerId(ledger, peerId);
  const peer = ledger.peers?.[canonicalId];
  if (!peer || peer.status === 'merged' || peer.status === 'deceased') return;
  if (peer.userLocked === true) return;
  if (peer.status === 'dormant' && !isFieldLocked(peer, 'status')) {
    peer.status = 'active';
  }
  if (Number.isFinite(floorNum)) {
    peer.lastSeenFloor = Math.max(peer.lastSeenFloor ?? -1, floorNum);
  }
}

function recomputeLastArchivedFloor(ledger, maxAllowed = Infinity) {
  let maxFloor = -1;
  for (const [key, entry] of Object.entries(ledger.floorIndex || {})) {
    const f = Number(key);
    if (!Number.isFinite(f) || f > maxAllowed) continue;
    if (entry && (entry.status === 'archived' || entry.status === 'skipped_by_safety')) {
      if (f > maxFloor) maxFloor = f;
    }
  }
  ledger.lastArchivedFloor = maxFloor;
}

function cloneLedgerStateForUndo(ledger) {
  const copy = {};
  for (const key of Object.keys(ledger)) {
    if (key === 'undoBuffer') continue;
    copy[key] = deepClone(ledger[key]);
  }
  return copy;
}

/* ==================== Exported Public API ==================== */

export function createEmptyLedger({ ledgerId, boundChatId } = {}) {
  const now = Date.now();
  return {
    schemaVersion: 2,
    ledgerId: ledgerId || generateShortUid('lg'),
    boundChatId: boundChatId ?? '',
    sessionToken: generateShortUid('sess'),
    createdAt: now,
    updatedAt: now,
    lastArchivedFloor: -1,
    floorIndex: {},
    observations: [],
    epochs: [],
    peers: {},
    relations: [],
    threads: [],
    worldState: {
      sceneState: {
        storyTime: '',
        location: '',
        presentPeers: [],
        atmosphere: '',
        ongoingActivity: '',
        sourceFloor: null,
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      },
      locations: [],
      factions: [],
      items: [],
    },
    mvuMirror: {
      detected: false,
      trackedKeys: [],
      latestValues: {},
      recentDeltas: [],
    },
    customTables: {},
    disabledBuiltins: [],
    staticPrefixSnapshot: null,
    embeddingIndex: {},
    undoBuffer: null,
  };
}

export function getEligibleArchiveFloor(chatLength, { skipLatestFloor = true } = {}) {
  if (!Number.isFinite(chatLength)) return -1;
  const len = Math.floor(chatLength);
  if (skipLatestFloor) {
    return len < 2 ? -1 : len - 2;
  }
  return len < 1 ? -1 : len - 1;
}

export function truncateFromFloor(ledger, fromFloor, { mode = 'delete', resetLocked = false } = {}) {
  const numericFromFloor = Number(fromFloor);
  if (!Number.isFinite(numericFromFloor) || numericFromFloor < 0) {
    return { removedCount: 0, undoToken: undefined };
  }
  const cutoff = Math.floor(numericFromFloor);
  const isDelete = mode === 'delete';
  const dropLocked = isDelete || Boolean(resetLocked);

  let undoToken;
  if (isDelete) {
    undoToken = generateShortUid('undo');
    const snapshot = cloneLedgerStateForUndo(ledger);
    ledger.undoBuffer = {
      token: undoToken,
      fromFloor: cutoff,
      createdAt: Date.now(),
      snapshot,
    };
  }

  let removedCount = 0;

  // 1. Floor index
  for (const key of Object.keys(ledger.floorIndex || {})) {
    if (Number(key) >= cutoff) {
      delete ledger.floorIndex[key];
    }
  }

  // 2. Observations
  const nextObs = [];
  for (const obs of ledger.observations || []) {
    const sf = obs?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(obs)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(obs, cutoff);
    } else if (resetLocked && ((obs.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      obs.lockedFields = [];
      obs.fieldLockFloors = {};
      obs.userLocked = false;
    }
    if (obs.updatedFloor != null && obs.updatedFloor >= cutoff) {
      obs.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
    }
    nextObs.push(obs);
  }
  ledger.observations = nextObs;

  // 3. Epochs (unarchive surviving observations belonging to removed epochs)
  const removedEpochIds = new Set();
  const nextEpochs = [];
  for (const ep of ledger.epochs || []) {
    const epFloor = ep.endFloor !== undefined ? ep.endFloor : ep.sourceFloor;
    if (epFloor !== null && epFloor !== undefined && epFloor >= cutoff) {
      if (dropLocked || !ep.userLocked) {
        removedEpochIds.add(ep.id);
        removedCount++;
        continue;
      }
    }
    nextEpochs.push(ep);
  }
  ledger.epochs = nextEpochs;
  if (removedEpochIds.size > 0) {
    for (const obs of ledger.observations) {
      if (obs.epochId && removedEpochIds.has(obs.epochId)) {
        obs.archived = false;
        obs.epochId = null;
      }
    }
  }

  // 4. Threads
  const nextThreads = [];
  for (const thread of ledger.threads || []) {
    const origin = thread.sourceFloor !== undefined ? thread.sourceFloor : thread.createdFloor;
    if (origin !== null && origin !== undefined && origin >= cutoff) {
      if (dropLocked || !hasAnyLock(thread)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(thread, cutoff);
    }
    if (thread.resolvedFloor !== null && thread.resolvedFloor !== undefined && thread.resolvedFloor >= cutoff) {
      if (dropLocked || !isFieldLocked(thread, 'status')) {
        thread.status = 'open';
        delete thread.resolvedFloor;
      }
    }
    if (!isDelete && resetLocked && ((thread.updatedFloor ?? -1) >= cutoff || (origin ?? -1) >= cutoff)) {
      thread.lockedFields = [];
      thread.fieldLockFloors = {};
      thread.userLocked = false;
    }
    if (thread.updatedFloor != null && thread.updatedFloor >= cutoff) {
      thread.updatedFloor = Math.max(origin ?? -1, cutoff - 1);
    }
    nextThreads.push(thread);
  }
  ledger.threads = nextThreads;

  // 5. Peers
  for (const [peerId, peer] of Object.entries(ledger.peers || {})) {
    const sf = peer?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(peer)) {
        delete ledger.peers[peerId];
        removedCount++;
        continue;
      }
    }
    // Prune floor-bound field locks on delete; clear locks on touched peers when refill + resetLocked
    if (isDelete) {
      pruneFloorBoundFieldLocks(peer, cutoff);
    } else if (resetLocked && ((peer.lastSeenFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      peer.lockedFields = [];
      peer.fieldLockFloors = {};
      peer.userLocked = false;
    }

    if (Array.isArray(peer.epistemicNotes)) {
      const prevLen = peer.epistemicNotes.length;
      peer.epistemicNotes = peer.epistemicNotes.filter(note => {
        if (note?.sourceFloor !== null && note?.sourceFloor !== undefined && note.sourceFloor >= cutoff) {
          return !dropLocked && Boolean(note.userLocked);
        }
        return true;
      });
      removedCount += prevLen - peer.epistemicNotes.length;
    }
    if (peer.lastSeenFloor != null && peer.lastSeenFloor >= cutoff) {
      peer.lastSeenFloor = Math.max(-1, cutoff - 1);
    }
  }

  // 6. Relations
  const nextRelations = [];
  for (const rel of ledger.relations || []) {
    const sf = rel?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(rel)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(rel, cutoff);
    }
    if (Array.isArray(rel.attitudeHistory)) {
      rel.attitudeHistory = rel.attitudeHistory.filter(h => h && (h.floor == null || h.floor < cutoff));
    }
    if (Array.isArray(rel.openKnots)) {
      const prevLen = rel.openKnots.length;
      rel.openKnots = rel.openKnots.filter(k => {
        if (k?.sinceFloor !== null && k?.sinceFloor !== undefined && k.sinceFloor >= cutoff) {
          return !dropLocked && Boolean(k.userLocked);
        }
        return true;
      });
      removedCount += prevLen - rel.openKnots.length;
      for (const k of rel.openKnots) {
        if (k && k.resolvedFloor !== null && k.resolvedFloor !== undefined && k.resolvedFloor >= cutoff) {
          if (dropLocked || !k.userLocked) {
            k.status = 'open';
            delete k.resolvedFloor;
          }
        }
      }
    }
    if (Array.isArray(rel.sharedHabits)) {
      const prevLen = rel.sharedHabits.length;
      rel.sharedHabits = rel.sharedHabits.filter(h => {
        if (!Array.isArray(h?.evidenceFloors) || h.evidenceFloors.length === 0) return true;
        const surviving = h.evidenceFloors.filter(f => f < cutoff);
        if (surviving.length === 0) {
          return !dropLocked && Boolean(h.userLocked);
        }
        h.evidenceFloors = surviving;
        return true;
      });
      removedCount += prevLen - rel.sharedHabits.length;
    }
    if (!isDelete && resetLocked && ((rel.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      rel.lockedFields = [];
      rel.fieldLockFloors = {};
      rel.userLocked = false;
    }
    if (rel.updatedFloor != null && rel.updatedFloor >= cutoff) {
      rel.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
    }
    nextRelations.push(rel);
  }
  ledger.relations = nextRelations;

  // 7. World State
  if (ledger.worldState) {
    for (const key of ['locations', 'factions', 'items']) {
      const list = ledger.worldState[key] || [];
      const kept = [];
      for (const item of list) {
        const sf = item?.sourceFloor;
        if (sf !== null && sf !== undefined && sf >= cutoff) {
          if (dropLocked || !hasAnyLock(item)) {
            removedCount++;
            continue;
          }
        }
        if (isDelete) {
          pruneFloorBoundFieldLocks(item, cutoff);
        } else if (resetLocked && ((item.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
          item.lockedFields = [];
          item.fieldLockFloors = {};
          item.userLocked = false;
        }
        if (item.updatedFloor != null && item.updatedFloor >= cutoff) {
          item.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
        }
        kept.push(item);
      }
      ledger.worldState[key] = kept;
    }

    const ss = ledger.worldState.sceneState;
    if (ss) {
      if (isDelete) {
        pruneFloorBoundFieldLocks(ss, cutoff);
      }
      if (ss.sourceFloor !== null && ss.sourceFloor !== undefined && ss.sourceFloor >= cutoff) {
        const defaults = { storyTime: '', location: '', presentPeers: [], atmosphere: '', ongoingActivity: '' };
        if (isDelete) {
          for (const [k, defVal] of Object.entries(defaults)) {
            if (!hasGlobalFieldLock(ss, k)) {
              ss[k] = defVal;
            }
          }
          ss.sourceFloor = null;
        } else if (resetLocked) {
          for (const [k, defVal] of Object.entries(defaults)) {
            ss[k] = defVal;
          }
          ss.lockedFields = [];
          ss.fieldLockFloors = {};
          ss.userLocked = false;
          ss.sourceFloor = null;
        } else if (!ss.userLocked) {
          for (const [k, defVal] of Object.entries(defaults)) {
            if (!isFieldLocked(ss, k)) {
              ss[k] = defVal;
            }
          }
          ss.sourceFloor = null;
        }
      }
    }
  }

  // 8. Custom Tables (schemas are ALWAYS preserved; global sourceFloor:null rows preserved)
  for (const table of Object.values(ledger.customTables || {})) {
    if (!table || !Array.isArray(table.rows)) continue;
    const keptRows = [];
    for (const row of table.rows) {
      const sf = row?.sourceFloor;
      if (sf !== null && sf !== undefined && sf >= cutoff) {
        if (dropLocked || !hasAnyLock(row)) {
          removedCount++;
          continue;
        }
      }
      if (isDelete) {
        pruneFloorBoundFieldLocks(row, cutoff);
      } else if (resetLocked && ((row.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
        row.lockedFields = [];
        row.fieldLockFloors = {};
        row.userLocked = false;
      }
      // Roll back floor-bound field mutations on surviving rows (including global sourceFloor:null rows)
      if (Array.isArray(row._fieldBackups) && row._fieldBackups.length > 0) {
        const toRollback = row._fieldBackups
          .filter(b => b && Number.isFinite(b.floor) && b.floor >= cutoff)
          .sort((a, b) => b.floor - a.floor);
        for (const b of toRollback) {
          if (!dropLocked && !resetLocked && isFieldLocked(row, b.field)) continue;
          if (b.hadPrev) {
            row[b.field] = deepClone(b.prevValue);
          } else {
            delete row[b.field];
          }
          removedCount++;
        }
        row._fieldBackups = row._fieldBackups.filter(b => b && Number.isFinite(b.floor) && b.floor < cutoff);
      }
      if (row.updatedFloor != null && row.updatedFloor >= cutoff) {
        row.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
      }
      keptRows.push(row);
    }
    table.rows = keptRows;
  }

  recomputeLastArchivedFloor(ledger, cutoff - 1);
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return undoToken ? { removedCount, undoToken } : { removedCount };
}

export function restoreLastDeleteUndo(ledger) {
  if (!ledger?.undoBuffer?.snapshot) return false;
  const restored = deepClone(ledger.undoBuffer.snapshot);
  for (const key of Object.keys(ledger)) {
    if (key === 'undoBuffer') continue;
    if (!(key in restored)) delete ledger[key];
  }
  for (const [key, val] of Object.entries(restored)) {
    ledger[key] = val;
  }
  ledger.undoBuffer = null;
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function syncWaterlineWithChat(ledger, cleanedChatRows = [], { skipLatestFloor = true } = {}) {
  const rows = Array.isArray(cleanedChatRows) ? cleanedChatRows : [];
  const validFloors = rows
    .map(r => Math.floor(Number(r?.floor)))
    .filter(f => Number.isFinite(f) && f >= 0);
  const maxRowFloor = validFloors.length > 0 ? Math.max(...validFloors) : -1;
  const chatLength = validFloors.length === 0 ? 0 : Math.max(validFloors.length, maxRowFloor + 1);
  const eligibleFloor = getEligibleArchiveFloor(chatLength, { skipLatestFloor });

  const indexedFloors = Object.keys(ledger.floorIndex || {}).map(Number).filter(Number.isFinite);
  const maxIndexedFloor = indexedFloors.length > 0 ? Math.max(...indexedFloors) : -1;
  const highestTracked = Math.max(ledger.lastArchivedFloor ?? -1, maxIndexedFloor);

  let truncated = false;
  let truncatedFrom;
  if (highestTracked > eligibleFloor) {
    truncatedFrom = eligibleFloor + 1;
    truncateFromFloor(ledger, truncatedFrom, { mode: 'delete' });
    truncated = true;
  }

  const dirtySet = new Set();
  const pendingSet = new Set();

  for (const row of rows) {
    const f = Math.floor(Number(row.floor));
    if (!Number.isFinite(f) || f < 0 || f > eligibleFloor) continue;
    const text = row.text !== undefined ? row.text : (row.cleanText ?? row.mes ?? '');
    const entry = ledger.floorIndex?.[f];
    if (entry && (entry.status === 'archived' || entry.status === 'skipped_by_safety')) {
      if (entry.status === 'archived' && entry.fingerprint && isFingerprintChanged(entry.fingerprint, text)) {
        dirtySet.add(f);
      }
    } else {
      pendingSet.add(f);
    }
  }

  const dirtyFloors = [...dirtySet].sort((a, b) => a - b);
  const pendingFloors = [...pendingSet].sort((a, b) => a - b);

  return {
    truncated,
    ...(truncated ? { truncatedFrom } : {}),
    dirtyFloors,
    pendingFloors,
  };
}

export function applyObserverDelta(ledger, floor, delta = {}, options = {}) {
  const { floorFingerprint, swipeId = 0, expectedSessionToken, status } = options || {};
  if (expectedSessionToken && ledger.sessionToken && expectedSessionToken !== ledger.sessionToken) {
    return { applied: false, reason: 'stale_session_token' };
  }

  const floorNum = Math.floor(Number(floor));
  if (!Number.isFinite(floorNum) || floorNum < 0) {
    return { applied: false, reason: 'invalid_floor' };
  }

  const normalizedFp = normalizeFingerprintInput(floorFingerprint);
  const safeDelta = delta && typeof delta === 'object' ? delta : {};

  // Handle safety-skipped floor without mutating domain state
  if (status === 'skipped_by_safety' || safeDelta.status === 'skipped_by_safety' || safeDelta.skippedBySafety === true) {
    ledger.floorIndex[floorNum] = {
      floor: floorNum,
      fingerprint: normalizedFp ?? ledger.floorIndex?.[floorNum]?.fingerprint ?? null,
      swipeId,
      status: 'skipped_by_safety',
      updatedAt: Date.now(),
    };
    ledger.lastArchivedFloor = Math.max(ledger.lastArchivedFloor ?? -1, floorNum);
    ledger.updatedAt = Date.now();
    return { applied: true };
  }

  // Strict frame === 'present' guard for worldState & customTables
  const rawObs = Array.isArray(safeDelta.observations)
    ? safeDelta.observations
    : (Array.isArray(safeDelta.observations_add) ? safeDelta.observations_add : []);

  const deltaFrameNonPresent = Boolean(safeDelta.frame && NON_PRESENT_FRAMES.has(safeDelta.frame));
  const allObsNonPresent =
    rawObs.length > 0 && rawObs.every(o => o && typeof o.frame === 'string' && NON_PRESENT_FRAMES.has(o.frame));
  const allowWorldAndTables = !deltaFrameNonPresent && !allObsNonPresent;

  // 1. Peer signals
  const rawPeerSignals = Array.isArray(safeDelta.peerSignals)
    ? safeDelta.peerSignals
    : (Array.isArray(safeDelta.peer_signals) ? safeDelta.peer_signals : []);

  for (const sig of rawPeerSignals) {
    if (!sig || typeof sig !== 'object') continue;
    const explicitId = String(sig.id || sig.peerId || sig.peer_id || '').trim();
    const cleanName = String(sig.name || '').trim();
    if (explicitId === 'user') continue;
    if (!explicitId && !cleanName) continue; // Never invent nameless phantom peer_xxx entries

    let rawId = explicitId;
    if (cleanName) {
      const candidateCanonical = rawId ? resolveCanonicalPeerId(ledger, rawId) : '';
      if (!candidateCanonical || !ledger.peers?.[candidateCanonical]) {
        const matched = Object.values(ledger.peers || {}).find(
          p => p && p.status !== 'merged' && (p.name === cleanName || (Array.isArray(p.aliases) && p.aliases.includes(cleanName))),
        );
        if (matched) {
          rawId = matched.id;
        } else if (!rawId) {
          rawId = generateShortUid('peer');
        }
      }
    }
    const peerId = resolveCanonicalPeerId(ledger, rawId);
    if (!peerId || peerId === 'user') continue;
    const existing = ledger.peers[peerId];

    if (!existing) {
      if (!cleanName && /^peer_[a-z0-9]+_[a-z0-9]+$/i.test(peerId)) continue;
      ledger.peers[peerId] = {
        id: peerId,
        name: cleanName || peerId,
        aliases: dedupeStrings(sig.aliases),
        tier: sig.tier || 'transient',
        status: VALID_PEER_STATUSES.has(sig.status) ? sig.status : 'active',
        mergedInto: null,
        factionIds: dedupeStrings(sig.factionIds),
        currentLocationId: sig.currentLocationId ?? null,
        sourceFloor: floorNum,
        lastSeenFloor: floorNum,
        mentionCount: 1,
        interactionCount: 1,
        summary: sig.summary || '',
        currentMindset: sig.currentMindset || '',
        epistemicNotes: normalizeEpistemicNotes(sig.epistemicNotes, floorNum),
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      };
      continue;
    }

    if (existing.userLocked === true) continue;

    existing.mentionCount = (existing.mentionCount || 0) + 1;
    if (existing.lastSeenFloor !== floorNum) {
      existing.interactionCount = (existing.interactionCount || 0) + 1;
    }
    existing.lastSeenFloor = Math.max(existing.lastSeenFloor ?? -1, floorNum);

    if (existing.status === 'dormant' && !isFieldLocked(existing, 'status')) {
      existing.status = 'active';
    }

    const patch = { ...sig };
    if (patch.status && !VALID_PEER_STATUSES.has(patch.status)) delete patch.status;
    if (patch.tier !== undefined) {
      const nextRank = TIER_RANK[patch.tier];
      const currRank = TIER_RANK[existing.tier] ?? 0;
      if (nextRank === undefined || nextRank <= currRank) {
        delete patch.tier;
      }
    }
    applyUnlockedFields(existing, patch, ['name', 'tier', 'status', 'currentLocationId', 'summary', 'currentMindset']);

    if (!isFieldLocked(existing, 'aliases') && Array.isArray(sig.aliases)) {
      existing.aliases = dedupeStrings([...(existing.aliases || []), ...sig.aliases]).filter(a => a !== existing.name);
    }
    if (!isFieldLocked(existing, 'factionIds') && Array.isArray(sig.factionIds)) {
      existing.factionIds = dedupeStrings([...(existing.factionIds || []), ...sig.factionIds]);
    }
    if (!isFieldLocked(existing, 'epistemicNotes') && Array.isArray(sig.epistemicNotes)) {
      existing.epistemicNotes = mergeEpistemicNotes(existing.epistemicNotes, sig.epistemicNotes, floorNum);
    }
  }

  // 2. Observations
  for (const raw of rawObs) {
    if (!raw || typeof raw !== 'object') continue;
    const id = raw.id || generateShortUid('obs');
    const knownBy = redirectPeerIdList(ledger, raw.knownBy || ['user']);
    const normalized = {
      id,
      sourceFloor: floorNum,
      storyTime: raw.storyTime ?? '',
      frame: raw.frame || safeDelta.frame || 'present',
      category: raw.category || 'event',
      visibility: raw.visibility || 'spoken',
      knownBy,
      fact: raw.fact ?? '',
      claims: Array.isArray(raw.claims) ? raw.claims.map(c => ({ ...c, speaker: resolveCanonicalPeerId(ledger, c.speaker) })) : [],
      verifiedQuotes: Array.isArray(raw.verifiedQuotes)
        ? raw.verifiedQuotes.map(q => ({
          ...q,
          speaker: resolveCanonicalPeerId(ledger, q.speaker),
          floor: q.floor !== undefined ? q.floor : floorNum,
        }))
        : [],
      priority: raw.priority || 'normal',
      pinned: Boolean(raw.pinned),
      archived: Boolean(raw.archived),
      lockedFields: Array.isArray(raw.lockedFields) ? dedupeStrings(raw.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(raw.userLocked),
    };

    const existingIdx = ledger.observations.findIndex(o => o.id === id);
    if (existingIdx >= 0) {
      const existing = ledger.observations[existingIdx];
      if (!existing.userLocked) {
        applyUnlockedFields(existing, normalized, [
          'storyTime', 'frame', 'category', 'visibility', 'knownBy',
          'fact', 'claims', 'verifiedQuotes', 'priority', 'pinned', 'archived',
        ]);
        if (existing.sourceFloor !== null) existing.sourceFloor = floorNum;
        existing.updatedFloor = floorNum;
      }
    } else {
      ledger.observations.push(normalized);
    }

    // Wake dormant peers mentioned in knownBy
    for (const pid of knownBy) {
      if (pid !== 'user') wakePeerIfDormant(ledger, pid, floorNum);
    }
  }

  // 3. Threads
  const rawThreads = Array.isArray(safeDelta.threads)
    ? safeDelta.threads
    : (Array.isArray(safeDelta.threadsUpsert)
      ? safeDelta.threadsUpsert
      : (Array.isArray(safeDelta.threads_upsert) ? safeDelta.threads_upsert : []));
  for (const t of rawThreads) {
    upsertThreadInternal(ledger, t, floorNum);
  }

  // 4. Directed Relations
  const rawRelations = Array.isArray(safeDelta.relations) ? safeDelta.relations : [];
  for (const rel of rawRelations) {
    upsertRelationInternal(ledger, rel, floorNum);
  }

  // 5. World State & Custom Tables (STRICT frame === 'present' guard)
  if (allowWorldAndTables) {
    const wu = safeDelta.worldUpdates || safeDelta.world_updates;
    if (wu && typeof wu === 'object' && (!wu.frame || !NON_PRESENT_FRAMES.has(wu.frame))) {
      const ssPatch = wu.sceneState || wu.scene_state;
      if (ssPatch && typeof ssPatch === 'object' && (!ssPatch.frame || !NON_PRESENT_FRAMES.has(ssPatch.frame))) {
        const ss = ledger.worldState.sceneState;
        if (ss && ss.userLocked !== true) {
          const normalizedPatch = { ...ssPatch };
          if (Array.isArray(ssPatch.presentPeers)) {
            normalizedPatch.presentPeers = redirectPeerIdList(ledger, ssPatch.presentPeers);
            for (const pid of normalizedPatch.presentPeers) {
              if (pid !== 'user') wakePeerIfDormant(ledger, pid, floorNum);
            }
          }
          const changed = applyUnlockedFields(ss, normalizedPatch, [
            'storyTime', 'location', 'presentPeers', 'atmosphere', 'ongoingActivity',
          ]);
          if (changed) ss.sourceFloor = floorNum;
        }
      }
      if (Array.isArray(wu.locations)) {
        for (const loc of wu.locations) {
          upsertWorldCollectionEntry(ledger.worldState.locations, loc, ['name', 'status', 'factionIds', 'clues', 'description'], floorNum);
        }
      }
      if (Array.isArray(wu.factions)) {
        for (const fac of wu.factions) {
          upsertWorldCollectionEntry(ledger.worldState.factions, fac, ['name', 'stance', 'relationsSummary', 'currentActivity', 'description'], floorNum);
        }
      }
      if (Array.isArray(wu.items)) {
        for (const itm of wu.items) {
          const normalizedItem = itm && typeof itm === 'object'
            ? { ...itm, ...(itm.owner ? { owner: resolveCanonicalPeerId(ledger, itm.owner) } : {}) }
            : itm;
          upsertWorldCollectionEntry(ledger.worldState.items, normalizedItem, ['name', 'owner', 'origin', 'secrets', 'triggerMeaning', 'description'], floorNum);
        }
      }
    }

    const tableOps = Array.isArray(safeDelta.customTableOps)
      ? safeDelta.customTableOps
      : (Array.isArray(safeDelta.custom_table_ops) ? safeDelta.custom_table_ops : []);

    for (const op of tableOps) {
      if (!op || typeof op !== 'object') continue;
      if (op.frame && NON_PRESENT_FRAMES.has(op.frame)) continue;
      const action = op.op || 'upsert';
      if (action === 'upsert' && op.tableId && op.row) {
        upsertCustomTableRow(ledger, op.tableId, op.row, { sourceFloor: floorNum, fromUser: false });
      } else if (action === 'delete' && op.tableId) {
        const table = ledger.customTables?.[op.tableId];
        if (!table) continue;
        const pk = table.schema.primaryKey;
        const keyVal = op.primaryKeyValue !== undefined ? op.primaryKeyValue : op.row?.[pk];
        if (keyVal === undefined) continue;
        const idx = table.rows.findIndex(r => r[pk] === keyVal);
        if (idx >= 0 && !hasAnyLock(table.rows[idx])) {
          table.rows.splice(idx, 1);
        }
      }
    }
  }

  // 6. Auto-promotion check
  evaluatePeerPromotions(ledger);

  // 7. Record floorIndex & advance waterline
  ledger.floorIndex[floorNum] = {
    floor: floorNum,
    fingerprint: normalizedFp ?? ledger.floorIndex?.[floorNum]?.fingerprint ?? null,
    swipeId,
    status: 'archived',
    updatedAt: Date.now(),
  };
  ledger.lastArchivedFloor = Math.max(ledger.lastArchivedFloor ?? -1, floorNum);
  ledger.updatedAt = Date.now();

  return { applied: true };
}

export function applyReflectorUpdate(ledger, update = {}, options = {}) {
  const { currentFloor, dormancyThreshold = 40, expectedSessionToken } = options || {};
  if (expectedSessionToken && ledger.sessionToken && expectedSessionToken !== ledger.sessionToken) {
    return { applied: false, reason: 'stale_session_token', promotedPeers: [], dormantPeers: [] };
  }

  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);
  const threshold = Number.isFinite(dormancyThreshold) ? dormancyThreshold : 40;
  const safeUpdate = update && typeof update === 'object' ? update : {};

  // 1. Peer reflections
  const peerReflections = Array.isArray(safeUpdate.peerReflections)
    ? safeUpdate.peerReflections
    : (Array.isArray(safeUpdate.peerUpdates) ? safeUpdate.peerUpdates : []);

  for (const ref of peerReflections) {
    if (!ref || typeof ref !== 'object' || ref.status === 'no_new_anomaly') continue;
    const peerId = resolveCanonicalPeerId(ledger, ref.peerId || ref.id);
    const peer = ledger.peers?.[peerId];
    if (!peer || peer.userLocked === true) continue;

    const patch = { ...ref };
    // Never overwrite peer.status with reflection workflow statuses like 'updated'
    if (patch.peerStatus && VALID_PEER_STATUSES.has(patch.peerStatus)) {
      patch.status = patch.peerStatus;
    } else if (!VALID_PEER_STATUSES.has(patch.status)) {
      delete patch.status;
    }

    applyUnlockedFields(peer, patch, ['currentMindset', 'summary', 'tier', 'status']);
    if (!isFieldLocked(peer, 'epistemicNotes') && Array.isArray(ref.epistemicNotes)) {
      peer.epistemicNotes = mergeEpistemicNotes(peer.epistemicNotes, ref.epistemicNotes, floorNum);
    }
  }

  // 2. Relation updates (preserving openKnots inertia)
  const relUpdates = Array.isArray(safeUpdate.relationUpdates) ? safeUpdate.relationUpdates : [];
  for (const rel of relUpdates) {
    upsertRelationInternal(ledger, rel, floorNum);
  }

  // 3. Thread updates
  const threadUpdates = Array.isArray(safeUpdate.threadUpdates) ? safeUpdate.threadUpdates : [];
  for (const t of threadUpdates) {
    upsertThreadInternal(ledger, t, floorNum);
  }

  // 4. Optional Epoch compaction
  let createdEpochId;
  const epochDraft = safeUpdate.epoch || safeUpdate.createEpoch;
  if (epochDraft && typeof epochDraft === 'object') {
    const epochId = epochDraft.id || generateShortUid('ep');
    const foldedIds = new Set(Array.isArray(epochDraft.foldedObservationIds) ? epochDraft.foldedObservationIds : []);
    const startFloor = epochDraft.startFloor ?? 0;
    const endFloor = epochDraft.endFloor ?? floorNum;

    if (epochDraft.archiveRange === true) {
      for (const obs of ledger.observations) {
        if (obs.sourceFloor != null && obs.sourceFloor >= startFloor && obs.sourceFloor <= endFloor) {
          foldedIds.add(obs.id);
        }
      }
    }

    for (const obs of ledger.observations) {
      if (foldedIds.has(obs.id)) {
        obs.archived = true;
        obs.epochId = epochId;
      }
    }

    ledger.epochs.push({
      id: epochId,
      title: epochDraft.title || `Epoch ${ledger.epochs.length + 1}`,
      startFloor,
      endFloor,
      summary: epochDraft.summary || '',
      keyTurns: Array.isArray(epochDraft.keyTurns) ? [...epochDraft.keyTurns] : [],
      consequences: Array.isArray(epochDraft.consequences) ? [...epochDraft.consequences] : [],
      representativeQuoteIds: Array.isArray(epochDraft.representativeQuoteIds) ? [...epochDraft.representativeQuoteIds] : [],
      foldedObservationIds: [...foldedIds],
      sourceFloor: floorNum,
      createdAt: Date.now(),
      userLocked: Boolean(epochDraft.userLocked),
    });
    createdEpochId = epochId;
  }

  // 5. Explicit & rule-based peer promotions
  const promotedPeers = evaluatePeerPromotions(ledger);
  if (Array.isArray(safeUpdate.promotePeers)) {
    for (const item of safeUpdate.promotePeers) {
      const pid = resolveCanonicalPeerId(ledger, typeof item === 'string' ? item : item?.peerId);
      const targetTier = typeof item === 'object' && item?.tier ? item.tier : 'core';
      const peer = ledger.peers?.[pid];
      if (!peer || peer.userLocked || isFieldLocked(peer, 'tier')) continue;
      if ((TIER_RANK[targetTier] ?? 0) > (TIER_RANK[peer.tier] ?? 0)) {
        peer.tier = targetTier;
        if (!promotedPeers.includes(pid)) promotedPeers.push(pid);
      }
    }
  }

  // 6. Dormancy sweep for active recurring/core peers inactive > dormancyThreshold with zero open knots / active threads
  const dormantPeers = [];
  for (const peer of Object.values(ledger.peers || {})) {
    if (!peer || peer.status !== 'active') continue;
    if (peer.tier !== 'recurring' && peer.tier !== 'core') continue;
    if (peer.userLocked === true || isFieldLocked(peer, 'status')) continue;

    const inactiveGap = floorNum - (peer.lastSeenFloor ?? -1);
    if (inactiveGap > threshold && !peerHasOpenKnotOrActiveThread(ledger, peer.id)) {
      peer.status = 'dormant';
      dormantPeers.push(peer.id);
    }
  }

  // 7. Reflector cycle invalidates frozen static prefix snapshot
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return {
    applied: true,
    promotedPeers,
    dormantPeers,
    ...(createdEpochId ? { createdEpochId } : {}),
  };
}

function findEntityForLock(ledger, kind, id) {
  switch (kind) {
    case 'peer':
    case 'peers':
      return ledger.peers?.[resolveCanonicalPeerId(ledger, id)] || ledger.peers?.[id] || null;
    case 'relation':
    case 'relations':
      return (ledger.relations || []).find(r => r.id === id || `${r.fromId}->${r.toId}` === id) || null;
    case 'observation':
    case 'observations':
      return (ledger.observations || []).find(o => o.id === id) || null;
    case 'thread':
    case 'threads':
      return (ledger.threads || []).find(t => t.id === id) || null;
    case 'location':
    case 'locations':
      return (ledger.worldState?.locations || []).find(x => x.id === id) || null;
    case 'faction':
    case 'factions':
      return (ledger.worldState?.factions || []).find(x => x.id === id) || null;
    case 'item':
    case 'items':
      return (ledger.worldState?.items || []).find(x => x.id === id) || null;
    case 'sceneState':
    case 'scene_state':
      return ledger.worldState?.sceneState || null;
    case 'customTableRow':
    case 'custom_table_row':
    case 'tableRow': {
      let tableId;
      let rowKey;
      if (id && typeof id === 'object') {
        tableId = id.tableId;
        rowKey = id.rowKey;
      } else if (typeof id === 'string' && id.includes('::')) {
        const idx = id.indexOf('::');
        tableId = id.slice(0, idx);
        rowKey = id.slice(idx + 2);
      }
      const table = ledger.customTables?.[tableId];
      if (!table) return null;
      const pk = table.schema.primaryKey;
      return table.rows.find(r => r[pk] === rowKey) || null;
    }
    default:
      return null;
  }
}

export function setEntityFieldLock(ledger, kind, id, field, value, { locked = true, sourceFloor = null } = {}) {
  const entity = findEntityForLock(ledger, kind, id);
  if (!entity) return false;

  const lockedFields = ensureLockedFields(entity);

  if (field === '*' || field === 'userLocked') {
    entity.userLocked = Boolean(locked);
  } else {
    if (value !== undefined) {
      entity[field] = value;
    }
    if (locked) {
      if (!lockedFields.includes(field)) lockedFields.push(field);
      entity.fieldLockFloors[field] = sourceFloor ?? null;
    } else {
      entity.lockedFields = lockedFields.filter(f => f !== field);
      delete entity.fieldLockFloors[field];
    }
  }

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function mergePeerAliases(ledger, sourcePeerId, targetPeerId) {
  if (
    !sourcePeerId ||
    !targetPeerId ||
    sourcePeerId === targetPeerId ||
    UNSAFE_KEYS.has(sourcePeerId) ||
    UNSAFE_KEYS.has(targetPeerId)
  ) {
    return { merged: false, redirectedCount: 0 };
  }
  const source = ledger.peers?.[sourcePeerId];
  const canonicalTargetId = resolveCanonicalPeerId(ledger, targetPeerId);
  const target = ledger.peers?.[canonicalTargetId];
  if (!source || !target || sourcePeerId === canonicalTargetId) {
    return { merged: false, redirectedCount: 0 };
  }
  // Guard against already-merged source or circular merge chains
  if (source.status === 'merged') {
    return { merged: false, redirectedCount: 0 };
  }
  let cycleCheck = canonicalTargetId;
  const seenCycle = new Set([sourcePeerId]);
  while (ledger.peers?.[cycleCheck]?.status === 'merged' && ledger.peers[cycleCheck].mergedInto) {
    if (seenCycle.has(cycleCheck)) {
      return { merged: false, redirectedCount: 0 };
    }
    seenCycle.add(cycleCheck);
    cycleCheck = ledger.peers[cycleCheck].mergedInto;
  }

  // Mark source merged and fold aliases/counts into target
  source.status = 'merged';
  source.mergedInto = canonicalTargetId;

  const newAliases = dedupeStrings([
    ...(target.aliases || []),
    source.name,
    ...(source.aliases || []),
  ]).filter(a => a !== target.name);
  target.aliases = newAliases;

  target.mentionCount = (target.mentionCount || 0) + (source.mentionCount || 0);
  target.interactionCount = (target.interactionCount || 0) + (source.interactionCount || 0);
  target.lastSeenFloor = Math.max(target.lastSeenFloor ?? -1, source.lastSeenFloor ?? -1);
  if (!isFieldLocked(target, 'factionIds')) {
    target.factionIds = dedupeStrings([...(target.factionIds || []), ...(source.factionIds || [])]);
  }
  if (!isFieldLocked(target, 'epistemicNotes') && Array.isArray(source.epistemicNotes)) {
    target.epistemicNotes = mergeEpistemicNotes(target.epistemicNotes, source.epistemicNotes, target.lastSeenFloor);
  }
  if (!isFieldLocked(target, 'tier') && (TIER_RANK[source.tier] ?? 0) > (TIER_RANK[target.tier] ?? 0)) {
    target.tier = source.tier;
  }

  let redirectedCount = 0;

  // 1. Redirect observations (knownBy, claims, verifiedQuotes)
  for (const obs of ledger.observations || []) {
    if (Array.isArray(obs.knownBy) && obs.knownBy.includes(sourcePeerId)) {
      obs.knownBy = dedupeStrings(obs.knownBy.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
    if (Array.isArray(obs.claims)) {
      for (const c of obs.claims) {
        if (c && c.speaker === sourcePeerId) {
          c.speaker = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
    if (Array.isArray(obs.verifiedQuotes)) {
      for (const q of obs.verifiedQuotes) {
        if (q && q.speaker === sourcePeerId) {
          q.speaker = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
  }

  // 2. Redirect threads (knownBy, involvedPeers)
  for (const thread of ledger.threads || []) {
    if (Array.isArray(thread.knownBy) && thread.knownBy.includes(sourcePeerId)) {
      thread.knownBy = dedupeStrings(thread.knownBy.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
    if (Array.isArray(thread.involvedPeers) && thread.involvedPeers.includes(sourcePeerId)) {
      thread.involvedPeers = dedupeStrings(thread.involvedPeers.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
  }

  // 3. Redirect sceneState.presentPeers & worldState.items.owner
  const presentPeers = ledger.worldState?.sceneState?.presentPeers;
  if (Array.isArray(presentPeers) && presentPeers.includes(sourcePeerId)) {
    ledger.worldState.sceneState.presentPeers = dedupeStrings(
      presentPeers.map(id => (id === sourcePeerId ? canonicalTargetId : id)),
    );
    redirectedCount++;
  }
  for (const item of ledger.worldState?.items || []) {
    if (item && item.owner === sourcePeerId) {
      item.owner = canonicalTargetId;
      redirectedCount++;
    }
  }

  // 4. Redirect relations & merge duplicate directed edges cleanly
  // Process native (untouched) edges first so target's existing relation fields/locks take precedence.
  const untouchedEdges = [];
  const redirectedEdges = [];

  for (const rel of ledger.relations || []) {
    let touched = false;
    let nextFrom = rel.fromId;
    let nextTo = rel.toId;
    if (nextFrom === sourcePeerId) {
      nextFrom = canonicalTargetId;
      touched = true;
    }
    if (nextTo === sourcePeerId) {
      nextTo = canonicalTargetId;
      touched = true;
    }
    if (touched) redirectedCount++;

    // Drop self-loops created by merging source into target
    if (nextFrom === nextTo) continue;

    rel.fromId = nextFrom;
    rel.toId = nextTo;
    if (touched) redirectedEdges.push(rel);
    else untouchedEdges.push(rel);
  }

  const edgeMap = new Map();
  const mergedRelations = [];

  for (const rel of [...untouchedEdges, ...redirectedEdges]) {
    const edgeKey = `${rel.fromId}->${rel.toId}`;

    if (!edgeMap.has(edgeKey)) {
      edgeMap.set(edgeKey, rel);
      mergedRelations.push(rel);
    } else {
      const primary = edgeMap.get(edgeKey);
      // Merge duplicate edge into primary without losing attitudes, knots, habits or locks
      for (const f of ['label', 'surfaceAttitude', 'innerAttitude', 'emotionalArc']) {
        if (!primary[f] && rel[f]) primary[f] = rel[f];
      }
      primary.openKnots = mergeKnotsWithInertia(primary.openKnots, rel.openKnots, rel.updatedFloor ?? primary.updatedFloor);
      primary.sharedHabits = mergeHabits(primary.sharedHabits, rel.sharedHabits, rel.updatedFloor ?? primary.updatedFloor);
      primary.secretsWithheld = dedupeStrings([...(primary.secretsWithheld || []), ...(rel.secretsWithheld || [])]);
      primary.debtsAndPromises = dedupeStrings([...(primary.debtsAndPromises || []), ...(rel.debtsAndPromises || [])]);
      primary.lockedFields = dedupeStrings([...(primary.lockedFields || []), ...(rel.lockedFields || [])]);
      primary.fieldLockFloors = { ...(rel.fieldLockFloors || {}), ...(primary.fieldLockFloors || {}) };
      primary.userLocked = Boolean(primary.userLocked || rel.userLocked);
      primary.updatedFloor = Math.max(primary.updatedFloor ?? -1, rel.updatedFloor ?? -1);
      if (primary.sourceFloor == null || (rel.sourceFloor != null && rel.sourceFloor < primary.sourceFloor)) {
        primary.sourceFloor = rel.sourceFloor;
      }
    }
  }
  ledger.relations = mergedRelations;

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return { merged: true, redirectedCount };
}

export function upsertCustomTableSchema(ledger, schema) {
  if (!schema || typeof schema !== 'object' || !String(schema.tableId || '').trim()) {
    throw new Error('Custom table schema requires a non-empty tableId');
  }
  const tableId = String(schema.tableId).trim();
  if (UNSAFE_KEYS.has(tableId)) {
    throw new Error(`Unsafe custom tableId rejected: ${tableId}`);
  }
  const columns = Array.isArray(schema.columns)
    ? schema.columns
      .filter(c => c && typeof c === 'object' && String(c.key || '').trim() && !UNSAFE_KEYS.has(String(c.key).trim()))
      .map(c => ({
        key: String(c.key).trim(),
        label: c.label || String(c.key).trim(),
        type: c.type || 'string',
        required: Boolean(c.required),
      }))
    : [];
  const primaryKey = String(schema.primaryKey || columns[0]?.key || 'id').trim();

  const normalizedSchema = {
    tableId,
    name: schema.name || tableId,
    description: schema.description || '',
    primaryKey,
    columns,
    updateRule: schema.updateRule || '',
    injectInPrefix: schema.injectInPrefix !== false,
    maxRowsInPrefix: Number.isFinite(schema.maxRowsInPrefix) ? schema.maxRowsInPrefix : 60,
    createdBy: schema.createdBy || 'user',
  };

  const existing = ledger.customTables?.[tableId];
  ledger.customTables[tableId] = {
    schema: normalizedSchema,
    rows: existing && Array.isArray(existing.rows) ? existing.rows : [],
  };

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return ledger.customTables[tableId];
}

export function deleteCustomTableSchema(ledger, tableId) {
  if (!ledger?.customTables || !Object.prototype.hasOwnProperty.call(ledger.customTables, tableId)) {
    return false;
  }
  delete ledger.customTables[tableId];
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function upsertCustomTableRow(ledger, tableId, row, { sourceFloor = null, fromUser = false } = {}) {
  if (!tableId || UNSAFE_KEYS.has(tableId)) return null;
  const table = ledger?.customTables?.[tableId];
  if (!table || !row || typeof row !== 'object' || Array.isArray(row)) return null;

  const pk = table.schema.primaryKey;
  const pkVal = row[pk];
  const hasValidPk = pkVal !== undefined && pkVal !== null && String(pkVal).trim() !== '';
  if (!fromUser && !hasValidPk) {
    return null;
  }
  const existing = hasValidPk ? table.rows.find(r => r[pk] === pkVal) : null;

  if (!existing) {
    const cleanRow = {};
    for (const [k, v] of Object.entries(row)) {
      if (UNSAFE_KEYS.has(k) || ROW_META_KEYS.has(k) || v === undefined) continue;
      cleanRow[k] = deepClone(v);
    }
    const newRow = {
      ...cleanRow,
      sourceFloor: sourceFloor ?? null,
      lockedFields: Array.isArray(row.lockedFields) ? dedupeStrings(row.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: fromUser ? (row.userLocked ?? true) : Boolean(row.userLocked),
    };
    table.rows.push(newRow);
    if (fromUser) ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
    return newRow;
  }

  if (!fromUser && existing.userLocked === true) {
    return null;
  }

  const isFloorMutation = !fromUser && sourceFloor !== null && sourceFloor !== undefined && Number.isFinite(Number(sourceFloor));
  const floorNum = isFloorMutation ? Math.floor(Number(sourceFloor)) : null;

  for (const [key, val] of Object.entries(row)) {
    if (UNSAFE_KEYS.has(key) || ROW_META_KEYS.has(key) || val === undefined) continue;
    if (!fromUser && isFieldLocked(existing, key)) continue;
    const prevVal = existing[key];
    const changed = JSON.stringify(prevVal) !== JSON.stringify(val);
    if (isFloorMutation && changed) {
      if (!Array.isArray(existing._fieldBackups)) existing._fieldBackups = [];
      const alreadyBackedUp = existing._fieldBackups.some(b => b.floor === floorNum && b.field === key);
      if (!alreadyBackedUp) {
        existing._fieldBackups.push({
          floor: floorNum,
          field: key,
          hadPrev: Object.prototype.hasOwnProperty.call(existing, key),
          prevValue: deepClone(prevVal),
        });
      }
    } else if ((fromUser || sourceFloor === null) && Array.isArray(existing._fieldBackups)) {
      // New baseline from user edit or global re-seed clears obsolete backups for this field
      existing._fieldBackups = existing._fieldBackups.filter(b => b.field !== key);
    }
    existing[key] = deepClone(val);
  }

  if (fromUser) {
    if (row.userLocked !== undefined) existing.userLocked = Boolean(row.userLocked);
    if (sourceFloor === null) existing.sourceFloor = null;
    ledger.staticPrefixSnapshot = null;
  } else if (existing.sourceFloor !== null && sourceFloor !== null && sourceFloor !== undefined) {
    // Keep existing global (sourceFloor === null) intact; floor-bound rows track earliest/latest floor
    existing.updatedFloor = sourceFloor;
  }

  ledger.updatedAt = Date.now();
  return existing;
}
