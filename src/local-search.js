/**
 * Token Estimator & Local Character-Bigram Fallback Retriever (v5.2)
 * Used when:
 * 1. Event count <= 40 (skip Retriever API call to save cost/latency).
 * 2. Secondary API times out or fails (graceful degradation).
 * 3. Event catalog exceeds Retriever LLM context window (Epoch + local pre-cropping).
 */

export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  let cjkCount = 0;
  let otherChars = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) {
      cjkCount++;
    } else {
      otherChars++;
    }
  }
  // Calibrated for modern BPE tokenizers (Claude / Gemini / DeepSeek / GPT-4o)
  return Math.ceil(cjkCount * 0.68 + otherChars * 0.28);
}

export function extractSearchGrams(text) {
  const s = String(text ?? '').toLowerCase();
  const grams = new Set();

  // Extract Latin/numeric tokens
  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of words) grams.add(w);

  // Extract CJK bigrams and trigrams (strips punctuation/spaces)
  const cjkRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      grams.add(run.slice(i, i + 2));
    }
  }
  return grams;
}

export function scoreQueryOverlap(queryGrams, targetText, extraKeywords = []) {
  if (!queryGrams || queryGrams.size === 0) return 0;
  const targetGrams = extractSearchGrams(targetText);
  let hits = 0;
  for (const g of queryGrams) {
    if (targetGrams.has(g)) hits += 1;
  }
  for (const kw of extraKeywords) {
    if (!kw) continue;
    const kwLower = String(kw).toLowerCase();
    if (queryGrams.has(kwLower)) {
      hits += 2.5;
    } else {
      const kwGrams = extractSearchGrams(kwLower);
      let kwHit = 0;
      for (const kg of kwGrams) {
        if (queryGrams.has(kg)) kwHit++;
      }
      if (kwGrams.size > 0 && kwHit / kwGrams.size >= 0.5) {
        hits += 2.0;
      }
    }
  }
  return hits / Math.sqrt(queryGrams.size + 2);
}

/**
 * Local deterministic retrieval for fallback or pre-cropping.
 * Strictly ignores superseded and uncertain events.
 */
export function localRetrieve(queryContextText, state, options = {}) {
  const maxEvents = options.maxEvents ?? 4;
  const maxThreads = options.maxThreads ?? 2;
  const queryGrams = extractSearchGrams(queryContextText);
  const inSceneNames = new Set(
    Object.values(state.characters || {})
      .filter(c => c.in_scene)
      .flatMap(c => [c.name, ...(c.aliases || [])]),
  );

  const activeEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );

  const scoredEvents = activeEvents.map(evt => {
    const cueWords = [
      ...(evt.cues?.entities || []),
      ...(evt.cues?.motifs || []),
      ...(evt.actors || []),
      evt.where || '',
      evt.category || '',
    ];
    const quoteText = (evt.quotes || []).map(q => q.text).join(' ');
    const lexical = scoreQueryOverlap(
      queryGrams,
      `${evt.summary} ${quoteText} ${evt.where || ''}`,
      cueWords,
    );
    const actorBoost = (evt.actors || []).some(a => inSceneNames.has(a)) ? 0.35 : 0;
    const importanceBoost = (evt.importance || 3) * 0.18;
    return {
      evt,
      score: lexical * 3.0 + actorBoost + importanceBoost,
      lexical,
    };
  });

  scoredEvents.sort((a, b) => b.score - a.score);
  const chosenEvents = scoredEvents.slice(0, maxEvents).map(item => ({
    id: item.evt.id,
    reason: item.lexical > 0 ? '本地词元与母题命中' : '高重要度基线兜底',
  }));

  // Threads: armed threads ALWAYS come first; open threads need lexical evidence (emotional knots are
  // always candidates); dormant threads are recalled only on a strong match.
  const armedThreads = [];
  const openCandidates = [];
  for (const th of state.threads || []) {
    if (th.status === 'armed') {
      armedThreads.push({ id: th.id, reason: '玩家指定下轮推进 (armed)' });
    } else if (th.status === 'open' || th.status === 'dormant') {
      const s = scoreQueryOverlap(
        queryGrams,
        `${th.context} ${th.resolve_condition || ''}`,
        th.owners || [],
      );
      const isKnot = th.kind === 'emotional_knot' && th.status === 'open';
      const minScore = th.status === 'dormant' ? (options.dormantMinScore ?? 0.6) : 0.0001;
      if (s >= minScore || isKnot) {
        openCandidates.push({ th, score: s + (isKnot ? 0.4 : 0) });
      }
    }
  }
  openCandidates.sort((a, b) => b.score - a.score);
  const remainingSlots = Math.max(0, maxThreads - armedThreads.length);
  const chosenThreads = [
    ...armedThreads.slice(0, maxThreads),
    ...openCandidates.slice(0, remainingSlots).map(x => ({
      id: x.th.id,
      reason: x.th.status === 'dormant' ? '本地强匹配唤醒休眠线程' : '本地条件匹配唤醒',
    })),
  ];

  // Habit: pick the in-scene habit whose stimulus best overlaps the current context (lexical only).
  let habitId = null;
  let bestHabitScore = 0;
  for (const ch of Object.values(state.characters || {})) {
    if (!ch.in_scene) continue;
    for (const hb of ch.habits || []) {
      if ((hb.evidence?.length || 0) < 2) continue;
      const sg = extractSearchGrams(hb.stimulus);
      if (sg.size === 0) continue;
      let hits = 0;
      for (const g of sg) if (queryGrams.has(g)) hits++;
      const ratio = hits / sg.size;
      if (hits >= 1 && ratio >= 0.2 && ratio > bestHabitScore) {
        bestHabitScore = ratio;
        habitId = hb.id;
      }
    }
  }

  // Build concise objective stance from active emotional knots or latest stage
  const activeKnot = (state.threads || []).find(
    t => t.kind === 'emotional_knot' && (t.status === 'open' || t.status === 'armed'),
  );
  let stance = '';
  if (activeKnot) {
    stance = `心里仍存有未消解的心结（关联 ${activeKnot.id}：${activeKnot.context}），言行保留相应情绪余波。`;
  } else {
    const mainChar = Object.values(state.characters || {}).find(c => c.in_scene);
    if (mainChar) {
      const latestStage = mainChar.stages?.[mainChar.stages.length - 1];
      if (latestStage) {
        stance = `${mainChar.name} 当前处于「${latestStage.label}」阶段（源自 ${latestStage.from_event || '初始设定'}）${mainChar.mask ? `，表层姿态：${mainChar.mask}` : ''}。`;
      }
    }
  }

  return {
    events: chosenEvents,
    threads: chosenThreads,
    stance,
    habit_id: habitId,
    degraded: true,
  };
}

/**
 * Pre-crops a huge event catalog (> maxCatalogEvents) using Epoch summaries + local search
 * before sending to the Retriever LLM so it never overflows secondary model limits.
 */
export function buildCompactEventCatalog(state, queryContextText, maxCatalogEvents = 400) {
  const validEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );

  let selected = validEvents;
  let cropped = false;

  if (validEvents.length > maxCatalogEvents) {
    cropped = true;
    const pinned = validEvents.filter(e => e.pinned || e.autoPinned);
    const recentCount = Math.min(80, Math.floor(maxCatalogEvents * 0.25));
    const recent = validEvents.slice(-recentCount);
    const keepIds = new Set([...pinned.map(e => e.id), ...recent.map(e => e.id)]);

    const queryGrams = extractSearchGrams(queryContextText);
    const middlePool = validEvents.filter(e => !keepIds.has(e.id));
    const scored = middlePool.map(e => ({
      e,
      s:
        scoreQueryOverlap(
          queryGrams,
          `${e.summary} ${(e.cues?.motifs || []).join(' ')}`,
          e.cues?.entities || [],
        ) + (e.importance || 3) * 0.1,
    }));
    scored.sort((a, b) => b.s - a.s);
    const quota = Math.max(0, maxCatalogEvents - keepIds.size);
    for (let i = 0; i < Math.min(quota, scored.length); i++) {
      keepIds.add(scored[i].e.id);
    }
    selected = validEvents.filter(e => keepIds.has(e.id));
  }

  const lines = selected.map(e => {
    const motifs = e.cues?.motifs?.length ? ` #${e.cues.motifs.slice(0, 2).join('#')}` : '';
    return `[${e.id}|#${e.floor_hint ?? '?'}|${e.category}|重${e.importance ?? 3}] ${e.summary}${motifs}`;
  });

  const epochLines = (state.epochs || []).map(
    ep => `[篇章:${ep.id}|${ep.from_event}~${ep.to_event}] ${ep.title}：${ep.summary}`,
  );

  return {
    catalogText: [
      ...(epochLines.length ? ['【宏观篇章索引】', ...epochLines, ''] : []),
      '【事件目录】',
      ...lines,
    ].join('\n'),
    totalValidEvents: validEvents.length,
    includedEvents: selected.length,
    cropped,
  };
}
