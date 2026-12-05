/**
 * Dual-Slot Prompt Compiler & Strict Priority Token Budget Allocator (v5.2)
 * Priority Order (highest -> lowest when truncating to fit tokenBudget):
 *   1. Armed Threads (player-forced or ripe unfinished threads)
 *   2. Epistemic Constraints (in-scene characters NOT in event.known_by)
 *   3. Selected Event Verbatim Quotes + Temporal Envelope (never injects uncertain/superseded)
 *   4. Current Psychological Stance (1 concise sentence, non-imperative)
 *   5. Open Selected Threads
 *   6. Pinned / Auto-Pinned Core Events + In-Scene Character Arc & Shared Dynamics
 *   7. State Table (deduplicating MVU-bound columns when mvuDedup is enabled)
 *   8. Cooldown-Gated Implicit Habit (max 1 per turn, requires >=2 evidence & off cooldown)
 */

import { estimateTokens } from './local-search.js';

function isCharacterKnownInEvent(charObj, knownByList = []) {
  if (!Array.isArray(knownByList) || knownByList.length === 0) return true;
  const charTokens = new Set(
    [charObj.id, charObj.name, ...(charObj.aliases || [])]
      .filter(Boolean)
      .map(s => String(s).trim().toLowerCase()),
  );
  return knownByList.some(k => charTokens.has(String(k).trim().toLowerCase()));
}

export function computeAdaptiveBudget(maxContextTokens = 32000, customCap = null) {
  if (customCap && Number(customCap) > 0) return Number(customCap);
  const ratioBudget = Math.round(maxContextTokens * 0.06);
  return Math.max(800, Math.min(2600, ratioBudget));
}

export function compileMemoryPrompts({
  state,
  retrieval,
  store,
  tokenBudget = 1800,
  isMvuMode = false,
  mvuDedup = true,
  mutateHabitCooldown = false,
}) {
  // Respect P0 manual preview lock if user locked the compiled text
  if (store?.overrides?.previewLock?.locked) {
    const staticText = store.overrides.previewLock.staticText || '';
    const dynamicText = store.overrides.previewLock.dynamicText || '';
    return {
      staticPrompt: staticText,
      dynamicPrompt: dynamicText,
      totalTokens: estimateTokens(staticText) + estimateTokens(dynamicText),
      budget: tokenBudget,
      lockedByUser: true,
      injectedItemIds: { events: [], threads: [], habit: null, blindspots: [] },
    };
  }

  const eventsById = new Map((state.events || []).map(e => [e.id, e]));
  const threadsById = new Map((state.threads || []).map(t => [t.id, t]));
  const inSceneChars = Object.values(state.characters || {}).filter(c => c.in_scene);
  const currentFloor = state.latestFloor ?? 0;

  // Collect candidate blocks tagged with priority (1 = highest, 8 = lowest) and target slot ('static' | 'dynamic')
  const blocks = [];
  const injectedItemIds = {
    events: [],
    threads: [],
    habit: null,
    blindspots: [],
  };

  // --- Priority 1 & 5: Selected Threads (Armed = P1, Open = P5) ---
  const selectedThreadIds = new Set((retrieval?.threads || []).map(t => (typeof t === 'string' ? t : t.id)));
  for (const th of state.threads || []) {
    if (th.status === 'armed') selectedThreadIds.add(th.id);
  }

  for (const tId of selectedThreadIds) {
    const th = threadsById.get(tId);
    if (!th || th.status === 'resolved' || th.status === 'dropped') continue;
    const isArmed = th.status === 'armed';
    const isDormant = th.status === 'dormant';
    const kindLabel =
      th.kind === 'emotional_knot'
        ? '未消解心结'
        : th.kind === 'promise'
          ? '待兑现约定'
          : '未完待续伏笔';
    const line = isArmed
      ? `- [${kindLabel}·${th.id}] ${th.context}（当前场景已具备自然推进契机：${th.resolve_condition || '顺势呼应'}，可自然带出但切忌生硬强转）`
      : isDormant
        ? `- [${kindLabel}·${th.id}·沉寂已久] 一件许久没再提起的旧事被眼前情境重新触动：${th.context}`
        : `- [${kindLabel}·${th.id}] 心里仍记挂着：${th.context}${th.resolve_condition ? `（待满足：${th.resolve_condition}）` : ''}`;

    blocks.push({
      priority: isArmed ? 1 : 5,
      slot: 'dynamic',
      section: 'threads',
      id: th.id,
      text: line,
    });
  }

  // --- Priority 2 & 3: Selected Events + Verbatim Quotes + Epistemic Constraints ---
  const selectedEventIds = (retrieval?.events || [])
    .map(e => (typeof e === 'string' ? e : e.id))
    .filter(Boolean);

  for (const eId of selectedEventIds) {
    const evt = eventsById.get(eId);
    if (!evt || evt.superseded_by || evt.certainty === 'uncertain') continue;

    const followUpNote = evt.follow_ups?.length
      ? ` [后续进展：${evt.follow_ups.map(f => `${f.note}(${f.event_id})`).join('；')}]`
      : '';
    const quoteLines = (evt.quotes || [])
      .filter(q => q.verified)
      .slice(0, 2)
      .map(q => `  「${q.speaker ? `${q.speaker}：` : ''}${q.text}」`)
      .join('\n');

    const evtBlock = [
      `- [历史回溯·#${evt.floor_hint}楼·${evt.category}·${evt.id}（过往记录，非当前现状）] ${evt.summary}${followUpNote}`,
      ...(quoteLines ? [quoteLines] : []),
    ].join('\n');

    blocks.push({
      priority: 3,
      slot: 'dynamic',
      section: 'events',
      id: evt.id,
      text: evtBlock,
    });

    // Check epistemic blindspots for in-scene characters!
    for (const ch of inSceneChars) {
      if (!isCharacterKnownInEvent(ch, evt.known_by)) {
        blocks.push({
          priority: 2,
          slot: 'dynamic',
          section: 'epistemic',
          id: `${ch.id}:${evt.id}`,
          text: `- ⚠️ 认知隔离：角色「${ch.name}」当时不在场且未知悉事件【${evt.id}】（${evt.summary}），其言行与心理不得提前知晓该信息。`,
        });
      }
    }
  }

  // --- Priority 4: Objective Psychological Stance ---
  if (retrieval?.stance && String(retrieval.stance).trim()) {
    blocks.push({
      priority: 4,
      slot: 'dynamic',
      section: 'stance',
      id: 'stance',
      text: `- 当下心理处境：${String(retrieval.stance).trim()}`,
    });
  }

  // --- Priority 6: Static Core Milestones & In-Scene Character Profiles + Shared Dynamics ---
  const pinnedEvents = (state.events || []).filter(
    e => (e.pinned || e.autoPinned) && !e.superseded_by && e.certainty !== 'uncertain',
  );
  for (const pEvt of pinnedEvents) {
    if (selectedEventIds.includes(pEvt.id)) continue; // Avoid duplicating in both static and dynamic
    const followNote = pEvt.follow_ups?.length
      ? `（后续：${pEvt.follow_ups[pEvt.follow_ups.length - 1].note}）`
      : '';
    blocks.push({
      priority: 6,
      slot: 'static',
      section: 'milestones',
      id: pEvt.id,
      text: `- [${pEvt.id}|#${pEvt.floor_hint}楼|${pEvt.category}] ${pEvt.summary}${followNote}`,
    });
  }

  for (const ch of inSceneChars) {
    const latestStage = ch.stages?.[ch.stages.length - 1];
    const prevStage = ch.stages?.length >= 2 ? ch.stages[ch.stages.length - 2] : null;
    const stageChainText = latestStage
      ? `${prevStage ? `由「${prevStage.label}」演进至` : ''}当前「${latestStage.label}」${latestStage.summary ? `（${latestStage.summary}）` : ''}`
      : '初始阶段';
    const dualityText =
      ch.mask || ch.desire
        ? ` | 表层姿态：${ch.mask || '自然'} ↔ 内在真实诉求：${ch.desire || '未显露'}`
        : '';
    const addressText = ch.address_terms?.length ? ` | 惯用称呼：${ch.address_terms.join('/')}` : '';
    const dynamicsText = ch.shared_dynamics?.length
      ? `\n  专属相处默契：${ch.shared_dynamics.join('；')}`
      : '';

    blocks.push({
      priority: 6,
      slot: 'static',
      section: 'characters',
      id: ch.id,
      text: `- ${ch.name}：情感脉络 ${stageChainText}${dualityText}${addressText}${dynamicsText}`,
    });
  }

  // --- Priority 7: Current State Table (deduplicating MVU-bound cells if enabled) ---
  const mvuBoundSet = new Set(Object.keys(state.stateTable?.mvuBind || {}));
  const cols = state.stateTable?.columns || [];
  const tableLines = [];
  for (const row of state.stateTable?.rows || []) {
    const visiblePairs = [];
    for (const col of cols) {
      const cellKey = `${row.id}.${col.key}`;
      if (isMvuMode && mvuDedup && mvuBoundSet.has(cellKey)) continue;
      const val = row.cells?.[col.key];
      if (val !== undefined && val !== '' && val !== '无') {
        visiblePairs.push(`${col.label}:${val}`);
      }
    }
    // Keep row only if it has meaningful non-MVU content (more than just its subject label)
    if (visiblePairs.length >= 2) {
      tableLines.push(`- ${visiblePairs.join(' | ')}`);
    }
  }
  if (tableLines.length > 0) {
    blocks.push({
      priority: 7,
      slot: 'static',
      section: 'table',
      id: 'state_table',
      text: tableLines.join('\n'),
    });
  }

  // --- Priority 8: Cooldown-Gated Implicit Habit ---
  // Only injected when the retriever explicitly matched its stimulus to the current scene (habit_id),
  // it has >= 2 independent evidences, and it is off cooldown. Max 1 per turn.
  let candidateHabit = null;
  if (retrieval?.habit_id) {
    for (const ch of inSceneChars) {
      for (const hb of ch.habits || []) {
        if (hb.id !== retrieval.habit_id) continue;
        if ((hb.evidence?.length || 0) < 2) continue;
        const lastFired = store?.habitLastFired?.[hb.id] ?? -999;
        const cooldown = hb.cooldown ?? 6;
        if (currentFloor - lastFired < cooldown) continue;
        candidateHabit = { charName: ch.name, habit: hb };
        break;
      }
      if (candidateHabit) break;
    }
  }

  if (candidateHabit) {
    blocks.push({
      priority: 8,
      slot: 'dynamic',
      section: 'habit',
      id: candidateHabit.habit.id,
      text: `- 下意识细节参考（自然契合时偶发流露，切忌刻意强调）：${candidateHabit.charName} 在「${candidateHabit.habit.stimulus}」时，往往会${candidateHabit.habit.behavior}。`,
    });
  }

  // --- Budget Allocation Pass ---
  // estimateTokens() is a heuristic (not a real tokenizer), so allocate against 92% of the budget.
  const wrapperOverheadTokens = 95;
  let remainingTokens = Math.max(100, Math.floor(tokenBudget * 0.92) - wrapperOverheadTokens);

  const orderedForAllocation = [...blocks].sort((a, b) => a.priority - b.priority);
  const acceptedSet = new Set();

  for (const blk of orderedForAllocation) {
    const cost = estimateTokens(blk.text) + 4;
    if (cost <= remainingTokens) {
      acceptedSet.add(blk);
      remainingTokens -= cost;

      if (blk.section === 'events') injectedItemIds.events.push(blk.id);
      if (blk.section === 'threads') injectedItemIds.threads.push(blk.id);
      if (blk.section === 'epistemic') injectedItemIds.blindspots.push(blk.id);
      if (blk.section === 'habit') {
        injectedItemIds.habit = blk.id;
        if (mutateHabitCooldown && store?.habitLastFired) {
          store.habitLastFired[blk.id] = currentFloor;
        }
      }
    }
  }

  // Assemble Static Slot
  const staticChars = blocks.filter(b => acceptedSet.has(b) && b.section === 'characters').map(b => b.text);
  const staticMilestones = blocks.filter(b => acceptedSet.has(b) && b.section === 'milestones').map(b => b.text);
  const staticTable = blocks.filter(b => acceptedSet.has(b) && b.section === 'table').map(b => b.text);

  const staticParts = [];
  if (staticChars.length) staticParts.push(`【在场角色关系脉络与相处默契】\n${staticChars.join('\n')}`);
  if (staticMilestones.length) staticParts.push(`【不可磨灭的过往基石记忆】\n${staticMilestones.join('\n')}`);
  if (staticTable.length) staticParts.push(`【当前时刻客观现状（以此为准）】\n${staticTable.join('\n')}`);
  const staticPrompt = staticParts.length ? `<arc_memory_core>\n${staticParts.join('\n\n')}\n</arc_memory_core>` : '';

  // Assemble Dynamic @D1 Slot
  const dynEvents = blocks.filter(b => acceptedSet.has(b) && b.section === 'events').map(b => b.text);
  const dynThreads = blocks.filter(b => acceptedSet.has(b) && b.section === 'threads').map(b => b.text);
  const dynStance = blocks.filter(b => acceptedSet.has(b) && b.section === 'stance').map(b => b.text);
  const dynHabit = blocks.filter(b => acceptedSet.has(b) && b.section === 'habit').map(b => b.text);
  const dynEpistemic = blocks.filter(b => acceptedSet.has(b) && b.section === 'epistemic').map(b => b.text);

  const dynamicParts = [];
  if (dynEvents.length) dynamicParts.push(`【本轮唤醒的过往原声回溯】\n${dynEvents.join('\n')}`);
  if (dynThreads.length || dynStance.length || dynHabit.length) {
    dynamicParts.push(
      `【角色当下内在处境参考（仅作心理背景，服从角色卡核心人设）】\n${[...dynStance, ...dynThreads, ...dynHabit].join('\n')}`,
    );
  }
  if (dynEpistemic.length) dynamicParts.push(`【视角与知情权边界】\n${dynEpistemic.join('\n')}`);
  const dynamicPrompt = dynamicParts.length ? `<arc_scene_cue>\n${dynamicParts.join('\n\n')}\n</arc_scene_cue>` : '';

  return {
    staticPrompt,
    dynamicPrompt,
    totalTokens: estimateTokens(staticPrompt) + estimateTokens(dynamicPrompt),
    budget: tokenBudget,
    lockedByUser: false,
    injectedItemIds,
  };
}
