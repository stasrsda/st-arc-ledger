/**
 * Background Maintenance Pass (v0.5.3)
 *
 * Fixes vs v0.5.2:
 * - Paraphrase-aware overlap deduplication: detects duplicate extractions of the SAME underlying moment
 *   across adjacent floors (<= 2 floors) even when the LLM rephrased the summary (similarity 0.45~0.75)
 *   by checking shared verified quote sentences OR shared specific entity + motif + actor overlap,
 *   while STILL never eating recurring daily events on different floors with distinct quotes/entities!
 * - Emits non-destructive `merge_duplicates` ops (unions quotes & preserves max importance) instead of
 *   abusing conflict `supersede_proposals` (which could accidentally quarantine unquoted pairs).
 */

import { generateShortUid, computeChangeRatio, normalizeTextForCompare } from './message-key.js';
import { gcOrphanOps, collectIssuedIds, remapOpIdsForUniqueness } from './fold-engine.js';
import { callSecondaryLLM } from './llm-agents.js';

function shareSubstantialQuote(evtA, evtB) {
  const qA = (evtA.quotes || []).filter(q => q?.verified && q.text);
  const qB = (evtB.quotes || []).filter(q => q?.verified && q.text);
  if (!qA.length || !qB.length) return false;
  for (const a of qA) {
    const na = normalizeTextForCompare(a.text);
    for (const b of qB) {
      const nb = normalizeTextForCompare(b.text);
      if (na === nb) return true;
      if (a.branchUid && a.branchUid === b.branchUid && 1 - computeChangeRatio(na, nb) >= 0.85) {
        return true;
      }
    }
  }
  return false;
}

function isSameWindowDuplicate(evtA, evtB) {
  const floorGap = Math.abs((evtB.floor_hint ?? 0) - (evtA.floor_hint ?? 0));
  if (floorGap > 2) return false;

  const textSim = 1 - computeChangeRatio(evtA.summary, evtB.summary);
  if (evtA.category === evtB.category && textSim >= 0.92) return true;

  // Signal 1: Exact same verified source quote cited on adjacent overlapping extraction windows
  if (shareSubstantialQuote(evtA, evtB)) return true;

  // Signal 2: Paraphrased summary of the same scene (floorGap <= 1, same category, shared rare entity + motif + Moderate lexical overlap)
  if (floorGap <= 1 && evtA.category === evtB.category) {
    const entA = new Set((evtA.cues?.entities || []).map(s => s.toLowerCase()));
    const entB = new Set((evtB.cues?.entities || []).map(s => s.toLowerCase()));
    let sharedEnt = 0;
    for (const x of entA) if (entB.has(x)) sharedEnt++;

    const motA = new Set((evtA.cues?.motifs || []).map(s => s.toLowerCase()));
    const motB = new Set((evtB.cues?.motifs || []).map(s => s.toLowerCase()));
    let sharedMot = 0;
    for (const x of motA) if (motB.has(x)) sharedMot++;

    if (sharedEnt >= 1 && (sharedMot >= 1 || sharedEnt >= 2) && textSim >= 0.35) {
      return true;
    }
  }

  return false;
}

export async function runMaintenancePass({
  chat,
  visiblePath,
  state,
  store,
  apiConfig = null,
  signal,
  raceGuard,
}) {
  const batchId = generateShortUid('maint');
  const latestBranchUid = visiblePath.length > 0
    ? visiblePath[visiblePath.length - 1].branchUid
    : 'bootstrap';

  const maintenanceOp = {
    batchId,
    createdAt: Date.now(),
    anchorBranchUid: latestBranchUid,
    revoked: false,
    new_events: [],
    merge_duplicates: [],
    supersede_proposals: [],
    thread_updates: [],
    alias_merges: [],
    new_epochs: [],
  };

  // 1. Paraphrase-aware window-overlap duplicate detection
  const activeEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );
  const droppedSet = new Set();

  for (let i = 0; i < activeEvents.length; i++) {
    const a = activeEvents[i];
    if (droppedSet.has(a.id)) continue;
    for (let j = i + 1; j < activeEvents.length; j++) {
      const b = activeEvents[j];
      if (droppedSet.has(b.id)) continue;
      if (isSameWindowDuplicate(a, b)) {
        maintenanceOp.merge_duplicates.push({
          drop: a.id,
          keep: b.id,
          reason: '后台维护：合并相邻窗口同源重复事件',
        });
        droppedSet.add(a.id);
        break;
      }
    }
  }

  // 2. Deterministic late-bound alias merge
  const chars = Object.values(state.characters || {});
  const mergedDupIds = new Set();
  for (let i = 0; i < chars.length; i++) {
    const primary = chars[i];
    if (mergedDupIds.has(primary.id)) continue;
    const knownAliases = new Set((primary.aliases || []).map(s => s.toLowerCase()));
    for (let j = 0; j < chars.length; j++) {
      if (i === j) continue;
      const candidate = chars[j];
      if (mergedDupIds.has(candidate.id)) continue;
      const candNames = [candidate.name, ...(candidate.aliases || [])].map(s => s.toLowerCase());
      if (candNames.some(nm => knownAliases.has(nm))) {
        maintenanceOp.alias_merges.push({
          primary: primary.id,
          duplicate: candidate.id,
        });
        mergedDupIds.add(candidate.id);
      }
    }
  }

  // 3. Optional LLM semantic maintenance pass (semantic duplicate check + missed thread closure + alias discovery + Epoch)
  const survivingEvents = activeEvents.filter(e => !droppedSet.has(e.id));
  const needEpoch = survivingEvents.length - (state.epochs?.length || 0) * 15 >= 15;

  if (apiConfig && (apiConfig.baseUrl || apiConfig.profileId || apiConfig.customTransport)) {
    try {
      const openThreads = (state.threads || []).filter(t => t.status === 'open');
      const recentEvents = survivingEvents.slice(-24).map(e => `[${e.id}|#${e.floor_hint}|${e.category}] ${e.summary}`);
      const charList = chars
        .filter(c => !mergedDupIds.has(c.id))
        .map(c => ({ id: c.id, name: c.name, aliases: c.aliases }));

      const llmRes = await callSecondaryLLM({
        role: 'maintenance',
        systemPrompt: `你是记忆库后台维护器。只输出严格 JSON：
1. 检查 recentEvents 中是否有相邻楼层对【同一件事】换了不同措辞重复记录的情况，输出 merge_duplicates: [{"drop": "旧或简略ID", "keep": "完整ID"}]（注意：不同楼层发生的多次相似日常绝不可合并）。
2. 检查 openThreads 是否已被 recentEvents 实际完结但漏标，若是则输出 thread_updates（status: "resolved" 并附 resolved_by_event_id）。
3. 检查 characters 列表中是否存在同一人物被拆成两个条目的情况，仅在确凿时输出 alias_merges。
4. 若 needEpoch 为 true，将尚未归入篇章的连续 15 条事件概括为 1 条宏观 Epoch 目录。`,
        userPrompt: JSON.stringify({
          needEpoch,
          characters: charList,
          openThreads: openThreads.map(t => ({ id: t.id, kind: t.kind, context: t.context, condition: t.resolve_condition })),
          recentEvents,
          outputSchema: {
            merge_duplicates: [],
            thread_updates: [],
            alias_merges: [],
            new_epochs: needEpoch ? [{ title: '', from_event: '', to_event: '', summary: '' }] : [],
          },
        }),
        apiConfig,
        signal,
        raceGuard,
      });

      const validEvtIds = new Set(survivingEvents.map(e => e.id));
      for (const md of llmRes?.merge_duplicates || []) {
        if (md?.drop && md?.keep && md.drop !== md.keep && validEvtIds.has(md.drop) && validEvtIds.has(md.keep) && !droppedSet.has(md.drop)) {
          maintenanceOp.merge_duplicates.push({ drop: md.drop, keep: md.keep, reason: 'LLM语义重复合并' });
          droppedSet.add(md.drop);
        }
      }
      if (Array.isArray(llmRes?.thread_updates)) {
        maintenanceOp.thread_updates.push(...llmRes.thread_updates);
      }
      if (Array.isArray(llmRes?.alias_merges)) {
        maintenanceOp.alias_merges.push(...llmRes.alias_merges);
      }
      if (Array.isArray(llmRes?.new_epochs)) {
        maintenanceOp.new_epochs.push(...llmRes.new_epochs);
      }
    } catch {
      // Non-fatal: deterministic maintenance + GC still apply cleanly
    }
  }

  // Fallback deterministic Epoch builder
  const finalSurviving = activeEvents.filter(e => !droppedSet.has(e.id));
  if (finalSurviving.length - (state.epochs?.length || 0) * 15 >= 15 && maintenanceOp.new_epochs.length === 0) {
    const startIdx = (state.epochs?.length || 0) * 15;
    const chunk = finalSurviving.slice(startIdx, startIdx + 15);
    if (chunk.length >= 15) {
      const first = chunk[0];
      const last = chunk[chunk.length - 1];
      maintenanceOp.new_epochs.push({
        id: `ep_${(state.epochs?.length || 0) + 1}`,
        from_event: first.id,
        to_event: last.id,
        title: `第 ${(state.epochs?.length || 0) + 1} 卷（#${first.floor_hint}~#${last.floor_hint}楼）`,
        summary: chunk.slice(0, 4).map(e => e.summary).join('；').slice(0, 140),
      });
    }
  }

  remapOpIdsForUniqueness(maintenanceOp, collectIssuedIds(store));

  const hasChanges =
    maintenanceOp.merge_duplicates.length > 0 ||
    maintenanceOp.supersede_proposals.length > 0 ||
    maintenanceOp.thread_updates.length > 0 ||
    maintenanceOp.alias_merges.length > 0 ||
    maintenanceOp.new_epochs.length > 0;

  if (hasChanges) {
    store.maintenanceOps = store.maintenanceOps || [];
    store.maintenanceOps.push(maintenanceOp);
  }

  store.lastMaintenanceFloor = state.latestFloor ?? 0;
  const gcReport = gcOrphanOps(chat, store, 50);

  return {
    batchId,
    applied: hasChanges,
    dedupedEvents: maintenanceOp.merge_duplicates.length + maintenanceOp.supersede_proposals.length,
    mergedAliases: maintenanceOp.alias_merges.length,
    closedThreads: maintenanceOp.thread_updates.length,
    createdEpochs: maintenanceOp.new_epochs.length,
    gcRemovedOps: gcReport.removedCount,
  };
}

export function revokeMaintenanceBatch(store, batchId) {
  const target = (store.maintenanceOps || []).find(m => m.batchId === batchId);
  if (!target) return false;
  target.revoked = true;
  return true;
}
