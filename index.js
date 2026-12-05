/**
 * ArcLedger SillyTavern Native Third-Party Extension Entry (v0.5.2-demo)
 * Directly importable in SillyTavern (`public/scripts/extensions/third-party/st-arc-ledger/`).
 * Zero external Python server required. Zero mandatory TavernHelper dependency.
 */

import {
  createEmptyLedgerStore,
  buildVisiblePath,
  foldState,
  collectIssuedIds,
  remapOpIdsForUniqueness,
  PRESET_TABLE_TEMPLATES,
} from './src/fold-engine.js';
import { compileMemoryPrompts, computeAdaptiveBudget } from './src/compiler.js';
import {
  runBootstrapAgent,
  runArchivistAgent,
  runRetrieverAgent,
  evaluateMemoryProbes,
} from './src/llm-agents.js';
import { detectMVUEnvironment, computeMvuDeltas } from './src/mvu-bridge.js';
import { runMaintenancePass } from './src/maintenance.js';
import { generateShortUid, computeFingerprint } from './src/message-key.js';

const MODULE_KEY = 'arcLedger';
const STATIC_PROMPT_KEY = 'arc_ledger_static';
const DYNAMIC_PROMPT_KEY = 'arc_ledger_dynamic';

const DEFAULT_GLOBAL_SETTINGS = {
  enabled: true,
  retrieverApi: {
    channel: 'direct', // 'direct' | 'profile'
    baseUrl: '',
    apiKey: '',
    model: 'gpt-4o-mini',
    profileId: '',
    timeoutMs: 20000,
  },
  archivistApi: {
    useSameAsRetriever: true,
    channel: 'direct',
    baseUrl: '',
    apiKey: '',
    model: 'gpt-4o-mini',
    profileId: '',
    timeoutMs: 30000,
  },
  injectionDepth: 1, // @D1
  customTokenBudget: 0, // 0 = auto adaptive (6% of context)
  mvuDedup: true,
};

let runtimeStatus = { state: 'idle', label: '空闲', activeController: null };
let lastRetrievalSnapshot = null;
let lastCompiledSnapshot = { staticPrompt: '', dynamicPrompt: '', totalTokens: 0, budget: 1800 };
let lastGroupTurnCache = { chatId: null, userBranchUid: null, retrieval: null };
const inFlightArchiveUids = new Set();
const archivistControllers = new Set();
const pendingArchivistPromises = new Set();

function isApiConfigured(cfg) {
  return Boolean(cfg && (cfg.baseUrl || cfg.profileId || typeof cfg.customTransport === 'function'));
}

function purgeEphemeralMessages(arr) {
  if (!Array.isArray(arr)) return 0;
  let removed = 0;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i]?._arcEphemeral) {
      arr.splice(i, 1);
      removed++;
    }
  }
  return removed;
}

function getSTContext() {
  return globalThis?.SillyTavern?.getContext?.() || null;
}

function getGlobalSettings() {
  const ctx = getSTContext();
  if (!ctx?.extensionSettings) return structuredClone(DEFAULT_GLOBAL_SETTINGS);
  if (!ctx.extensionSettings[MODULE_KEY]) {
    ctx.extensionSettings[MODULE_KEY] = structuredClone(DEFAULT_GLOBAL_SETTINGS);
  }
  return ctx.extensionSettings[MODULE_KEY];
}

function saveGlobalSettings() {
  const ctx = getSTContext();
  ctx?.saveSettingsDebounced?.();
}

function getChatStore() {
  const ctx = getSTContext();
  if (!ctx?.chatMetadata) return createEmptyLedgerStore();
  if (!ctx.chatMetadata[MODULE_KEY]) {
    ctx.chatMetadata[MODULE_KEY] = createEmptyLedgerStore();
  }
  return ctx.chatMetadata[MODULE_KEY];
}

async function persistChatStore() {
  const ctx = getSTContext();
  if (typeof ctx?.saveMetadata === 'function') {
    await ctx.saveMetadata();
  } else {
    ctx?.saveMetadataDebounced?.();
  }
}

function getEffectiveApiConfig(kind = 'retriever') {
  const gs = getGlobalSettings();
  if (kind === 'archivist' && !gs.archivistApi?.useSameAsRetriever) {
    return gs.archivistApi;
  }
  return gs.retrieverApi;
}

function updateTopbarBadge(state, label) {
  runtimeStatus.state = state;
  runtimeStatus.label = label;
  if (typeof document === 'undefined') return;
  const el = document.getElementById('arc-ledger-topbar-badge');
  if (!el) return;
  el.className = state === 'busy' ? 'busy' : state === 'error' ? 'error' : '';
  const textSpan = el.querySelector('.arc-badge-text');
  if (textSpan) textSpan.textContent = `弧光账本 · ${label}`;
}

function injectCompiledPromptsIntoST(compiled, depth = 1) {
  const ctx = getSTContext();
  if (typeof ctx?.setExtensionPrompt !== 'function') return false;
  // IN_PROMPT = 0, IN_CHAT = 1; SYSTEM role = 0
  ctx.setExtensionPrompt(STATIC_PROMPT_KEY, compiled.staticPrompt || '', 0, 0, false, 0);
  ctx.setExtensionPrompt(DYNAMIC_PROMPT_KEY, compiled.dynamicPrompt || '', 1, depth, false, 0);
  return true;
}

/**
 * Re-folds derived state immediately on chat change / swipe / delete / edit and refreshes static prompt.
 */
async function refreshDerivedStateAndPrompt() {
  const ctx = getSTContext();
  if (!ctx) return null;
  const gs = getGlobalSettings();
  if (!gs.enabled) {
    injectCompiledPromptsIntoST({ staticPrompt: '', dynamicPrompt: '' }, gs.injectionDepth);
    return null;
  }

  const store = getChatStore();
  const mvuEnv = await detectMVUEnvironment({
    chat: ctx.chat,
    chatMetadata: ctx.chatMetadata,
  });
  const visiblePath = buildVisiblePath(ctx.chat || []);
  const derived = foldState(visiblePath, store, {
    overrideMvuStatData: mvuEnv.statData,
  });

  const budget = computeAdaptiveBudget(ctx.maxContext || 32000, gs.customTokenBudget);
  const compiled = compileMemoryPrompts({
    state: derived,
    retrieval: lastRetrievalSnapshot,
    store,
    tokenBudget: budget,
    isMvuMode: mvuEnv.detected,
    mvuDedup: gs.mvuDedup,
    mutateHabitCooldown: false,
  });

  lastCompiledSnapshot = compiled;
  injectCompiledPromptsIntoST(compiled, gs.injectionDepth);
  return { derived, mvuEnv, visiblePath, store };
}

/**
 * Background Async Archivist Pipeline (runs in parallel while Main LLM streams its reply!)
 * Protected by per-branch in-flight lock, AbortController cancellation on chat switch,
 * compact fingerprint storage (no full raw text duplication), and commit-time ID collision remapping.
 */
function triggerParallelArchivist({ expectedChatId, itemsToArchive, mvuEnv }) {
  const ctx = getSTContext();
  if (!ctx || !itemsToArchive || itemsToArchive.length === 0) return Promise.resolve(null);

  const apiConfig = getEffectiveApiConfig('archivist');
  if (!isApiConfigured(apiConfig)) return Promise.resolve(null);

  const freshItems = itemsToArchive.filter(it => !inFlightArchiveUids.has(it.branchUid));
  if (freshItems.length === 0) return Promise.resolve(null);
  for (const it of freshItems) inFlightArchiveUids.add(it.branchUid);

  const archCtrl = new AbortController();
  archivistControllers.add(archCtrl);
  const raceGuard = () => getSTContext()?.chatId === expectedChatId && !archCtrl.signal.aborted;

  const taskPromise = (async () => {
    try {
      const storeSnapshot = getChatStore();
      const visiblePath = buildVisiblePath(ctx.chat || []);
      const derived = foldState(visiblePath, storeSnapshot, { overrideMvuStatData: mvuEnv?.statData });

      const mvuSnapshots = visiblePath.filter(p => p.mvuStatData).map(p => p.mvuStatData);
      const mvuDeltas =
        mvuSnapshots.length >= 2
          ? computeMvuDeltas(mvuSnapshots[mvuSnapshots.length - 2], mvuSnapshots[mvuSnapshots.length - 1])
          : [];

      const nextSeq = collectIssuedIds(storeSnapshot).size + 1;
      const rawOp = await runArchivistAgent({
        itemsToExtract: freshItems,
        state: derived,
        store: storeSnapshot,
        mvuDeltas,
        nextEventSeq: nextSeq,
        apiConfig,
        signal: archCtrl.signal,
        raceGuard,
      });

      if (!raceGuard() || !rawOp) return null;

      // Re-fetch live store AFTER async return and remap IDs against latest committed IDs (prevents parallel ID clash!)
      const liveCtx = getSTContext();
      if (!liveCtx || liveCtx.chatId !== expectedChatId) return null;
      const commitStore = getChatStore();
      remapOpIdsForUniqueness(rawOp, collectIssuedIds(commitStore));

      // Map cited verbatim quotes per branchUid so quote-anchored edit invalidation works across batch members
      const quotesByBranch = new Map();
      for (const evt of rawOp.new_events || []) {
        for (const q of evt.quotes || []) {
          if (q?.verified && q.branchUid && q.text) {
            if (!quotesByBranch.has(q.branchUid)) quotesByBranch.set(q.branchUid, []);
            quotesByBranch.get(q.branchUid).push(q.text);
          }
        }
      }

      const anchorItem = freshItems[freshItems.length - 1];
      for (const item of freshItems) {
        const baseFp = computeFingerprint(item.cleanText);
        const citedQuotes = quotesByBranch.get(item.branchUid) || [];
        if (item.branchUid === anchorItem.branchUid) {
          commitStore.ops[item.branchUid] = {
            ...rawOp,
            createdAt: Date.now(),
            baseFp,
            ...(citedQuotes.length ? { citedQuotes } : {}),
          };
        } else {
          commitStore.ops[item.branchUid] = {
            createdAt: Date.now(),
            baseFp,
            ...(citedQuotes.length ? { citedQuotes } : {}),
            mergedInto: anchorItem.branchUid,
          };
        }
      }

      await persistChatStore();

      const updatedPath = buildVisiblePath(liveCtx.chat || []);
      const updatedDerived = foldState(updatedPath, commitStore);
      if (updatedDerived.latestFloor - (commitStore.lastMaintenanceFloor || 0) >= 20) {
        await runMaintenancePass({
          chat: liveCtx.chat,
          visiblePath: updatedPath,
          state: updatedDerived,
          store: commitStore,
          apiConfig,
          signal: archCtrl.signal,
          raceGuard,
        });
        if (raceGuard()) await persistChatStore();
      }
      return rawOp;
    } catch (err) {
      if (err?.message !== 'RACE_GUARD_ABORTED' && err?.message !== 'ABORTED_BY_USER') {
        console.warn('[ArcLedger] Background Archivist skipped/failed:', err.message);
      }
      return null;
    } finally {
      archivistControllers.delete(archCtrl);
      for (const it of freshItems) inFlightArchiveUids.delete(it.branchUid);
    }
  })();

  pendingArchivistPromises.add(taskPromise);
  taskPromise.finally(() => pendingArchivistPromises.delete(taskPromise));
  return taskPromise;
}

/**
 * SillyTavern Native Generation Interceptor (v0.5.3 "One-Blocking Retriever + Parallel Async Archivist")
 */
globalThis.arcLedgerGenerateInterceptor = async function (chat, contextSize, abort, type) {
  const gs = getGlobalSettings();
  if (!gs.enabled) return;

  const ctx = getSTContext();
  if (ctx?.chat) purgeEphemeralMessages(ctx.chat);

  // Guard 0: Skip quiet, impersonate, swipe, regenerate, continue — 0ms fast pass!
  if (type && type !== 'normal') {
    await refreshDerivedStateAndPrompt();
    return;
  }

  if (!ctx || !Array.isArray(chat) || chat.length === 0) return;

  const expectedChatId = ctx.chatId;
  const store = getChatStore();
  const ctrl = new AbortController();
  runtimeStatus.activeController = ctrl;
  const raceGuard = () => getSTContext()?.chatId === expectedChatId && !ctrl.signal.aborted;

  try {
    const mvuEnv = await detectMVUEnvironment({ chat: ctx.chat, chatMetadata: ctx.chatMetadata });
    const visiblePath = buildVisiblePath(ctx.chat);

    // Lazy Turn-1 Bootstrap: ONLY runs AFTER player picks greeting & sends Turn 1 (has user message at index >= 1)
    const retrieverApiCfg = getEffectiveApiConfig('retriever');
    const archivistApiCfg = getEffectiveApiConfig('archivist');
    const hasConfiguredApi = isApiConfigured(retrieverApiCfg);
    const hasPlayerSentTurn = visiblePath.length >= 2 && visiblePath.some((p, idx) => idx >= 1 && p.isUser);

    if (!store.bootstrapped && hasPlayerSentTurn && isApiConfigured(archivistApiCfg)) {
      updateTopbarBadge('busy', '首轮建档中...');
      try {
        const charObj = ctx.characters?.[ctx.characterId] || {};
        const openingText = visiblePath[0]?.cleanText || '';
        const boot = await runBootstrapAgent({
          charName: ctx.name2 || charObj.name || '角色',
          userName: ctx.name1 || '玩家',
          charDescription: charObj.description || '',
          openingGreeting: openingText,
          mvuStatData: mvuEnv.statData,
          store,
          apiConfig: archivistApiCfg,
          signal: ctrl.signal,
          raceGuard,
        });
        if (boot?.parsed && raceGuard()) {
          store.bootstrapOp = boot.parsed;
          if (boot.parsed.template_id && PRESET_TABLE_TEMPLATES[boot.parsed.template_id]) {
            const tpl = PRESET_TABLE_TEMPLATES[boot.parsed.template_id];
            store.stateTableSchema.templateId = tpl.id;
            store.stateTableSchema.name = tpl.name;
            store.stateTableSchema.columns = structuredClone(tpl.columns);
          }
          if (Array.isArray(boot.parsed.custom_categories)) {
            for (const cat of boot.parsed.custom_categories) {
              if (cat && !store.categories.includes(cat)) store.categories.push(cat);
            }
          }
          if (Object.keys(boot.validMvuBind || {}).length > 0) {
            store.stateTableSchema.mvuBind = boot.validMvuBind;
          }
          if (boot.parsed.character_in_scene_bind) {
            store.stateTableSchema.characterInSceneBind = boot.parsed.character_in_scene_bind;
          }
          store.bootstrapped = true;
          await persistChatStore();
        }
      } catch (e) {
        console.warn('[ArcLedger] Lazy Bootstrap degraded gracefully:', e.message);
      }
    }

    if (!raceGuard()) return;

    const derived = foldState(visiblePath, store, { overrideMvuStatData: mvuEnv.statData });
    const latestMsg = visiblePath[visiblePath.length - 1];
    const recentSnippet = visiblePath
      .slice(-5, -1)
      .map(p => `${p.speaker}: ${p.cleanText}`)
      .join('\n');

    // Step 1 (Parallel, Non-Blocking!): Kick off Archivist for confirmed prior turns (excluding current user msg)
    const priorUnextracted = derived.unextractedItems.filter(
      it => it.branchUid !== latestMsg?.branchUid,
    );
    if (priorUnextracted.length > 0 && isApiConfigured(archivistApiCfg)) {
      triggerParallelArchivist({
        expectedChatId,
        itemsToArchive: priorUnextracted.slice(0, 8),
        mvuEnv,
      });
    }

    // Step 2 (Fast Blocking ~1.5-3s, or 0ms if <=40 events): Run Retriever for current turn
    // Group-chat dedup: if multiple AI characters reply to the exact same latest user message,
    // reuse the cached retrieval without re-calling Retriever LLM or double-firing habit cooldown.
    const latestUserItem = [...visiblePath].reverse().find(p => p.isUser) || null;
    const isSameGroupUserTurn = Boolean(
      latestUserItem &&
      lastGroupTurnCache.chatId === expectedChatId &&
      lastGroupTurnCache.userBranchUid === latestUserItem.branchUid &&
      lastGroupTurnCache.retrieval,
    );

    let retrieval;
    if (isSameGroupUserTurn) {
      retrieval = lastGroupTurnCache.retrieval;
    } else {
      updateTopbarBadge('busy', '唤醒记忆...');
      retrieval = await runRetrieverAgent({
        userMessageText: latestUserItem?.cleanText || latestMsg?.cleanText || '',
        recentChatSnippet: recentSnippet,
        state: derived,
        store,
        apiConfig: hasConfiguredApi ? retrieverApiCfg : null,
        signal: ctrl.signal,
        raceGuard,
      });
      if (latestUserItem) {
        lastGroupTurnCache = {
          chatId: expectedChatId,
          userBranchUid: latestUserItem.branchUid,
          retrieval,
        };
      }
    }
    lastRetrievalSnapshot = retrieval;

    // Step 3: Compile within strict token budget and inject!
    const budget = computeAdaptiveBudget(contextSize || ctx.maxContext || 32000, gs.customTokenBudget);
    const compiled = compileMemoryPrompts({
      state: derived,
      retrieval,
      store,
      tokenBudget: budget,
      isMvuMode: mvuEnv.detected,
      mvuDedup: gs.mvuDedup,
      mutateHabitCooldown: !isSameGroupUserTurn,
    });
    lastCompiledSnapshot = compiled;

    const injectedOk = injectCompiledPromptsIntoST(compiled, gs.injectionDepth);
    // Safe fallback: ONLY insert into `chat` if `chat` is a separate prompt buffer (`chat !== ctx.chat`),
    // NEVER mutating persistent `ctx.chat` history!
    if (!injectedOk && compiled.dynamicPrompt && chat !== ctx.chat) {
      chat.splice(Math.max(0, chat.length - 1), 0, {
        is_system: true,
        _arcEphemeral: true,
        name: 'ArcLedger',
        mes: `${compiled.staticPrompt}\n${compiled.dynamicPrompt}`.trim(),
      });
    }

    updateTopbarBadge('idle', `就绪 (${compiled.totalTokens}t)`);
  } catch (err) {
    console.warn('[ArcLedger] Interceptor degraded safely:', err.message);
    updateTopbarBadge('error', '已降级放行');
  } finally {
    runtimeStatus.activeController = null;
  }
};

/* ---------------- Visual Workbench Modal & 5-Point Runtime Verifier ---------------- */

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function openWorkbenchModal() {
  document.getElementById('arc-ledger-modal')?.remove();
  const snap = await refreshDerivedStateAndPrompt();
  const state = snap?.derived || foldState([], createEmptyLedgerStore());
  const store = getChatStore();
  const gs = getGlobalSettings();

  let activeTab = 'preview';
  let categoryFilter = 'ALL';
  let searchQuery = '';

  const backdrop = document.createElement('div');
  backdrop.id = 'arc-ledger-modal';
  backdrop.className = 'arc-modal-backdrop';

  const render = () => {
    const eventsFiltered = (state.events || []).filter(e => {
      if (categoryFilter !== 'ALL' && e.category !== categoryFilter) return false;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const hay = `${e.id} ${e.summary} ${e.where || ''} ${(e.actors || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    backdrop.innerHTML = `
      <div class="arc-modal-window">
        <div class="arc-modal-header">
          <div class="arc-modal-title">
            <span>📖 弧光账本 · ArcLedger (v0.5.2 Demo)</span>
            <span class="arc-tag ok">事件 ${state.events.length}</span>
            <span class="arc-tag warn">未完线程 ${state.threads.filter(t => t.status === 'open' || t.status === 'armed').length}</span>
            <span class="arc-tag">注入 ${lastCompiledSnapshot.totalTokens}/${lastCompiledSnapshot.budget}t</span>
          </div>
          <div style="display:flex;gap:8px;">
            ${runtimeStatus.activeController ? `<button class="arc-btn danger" id="arc-abort-now">⏭️ 跳过当前提取</button>` : ''}
            <button class="arc-btn" id="arc-close-modal">✕ 关闭</button>
          </div>
        </div>

        <div class="arc-tabs">
          <button class="arc-tab-btn ${activeTab === 'preview' ? 'active' : ''}" data-tab="preview">🎭 场记预览与总控</button>
          <button class="arc-tab-btn ${activeTab === 'events' ? 'active' : ''}" data-tab="events">🔒 定死事件库 (${state.events.length})</button>
          <button class="arc-tab-btn ${activeTab === 'threads' ? 'active' : ''}" data-tab="threads">🧵 伏笔与心结 (${state.threads.length})</button>
          <button class="arc-tab-btn ${activeTab === 'chars' ? 'active' : ''}" data-tab="chars">💞 角色情感与默契</button>
          <button class="arc-tab-btn ${activeTab === 'table' ? 'active' : ''}" data-tab="table">📋 现状硬表与MVU</button>
          <button class="arc-tab-btn ${activeTab === 'settings' ? 'active' : ''}" data-tab="settings">⚙️ 副API · 备份 · 真机自检</button>
        </div>

        <div class="arc-modal-body" id="arc-tab-content"></div>
      </div>
    `;

    const body = backdrop.querySelector('#arc-tab-content');

    if (activeTab === 'preview') {
      const lock = store.overrides.previewLock;
      const diagSummary = lastRetrievalSnapshot
        ? `上轮检索：选中事件 ${(lastRetrievalSnapshot.events || []).map(e => e.id).join(', ') || '无'} | 线程 ${(lastRetrievalSnapshot.threads || []).map(t => t.id).join(', ') || '无'} | 模式：${lastRetrievalSnapshot.degraded ? '本地降级' : '副API语义检索'}`
        : '上轮检索：尚无记录';
      body.innerHTML = `
        <div class="arc-toolbar">
          <label><input type="checkbox" id="arc-enable-toggle" ${gs.enabled ? 'checked' : ''}/> 启用弧光账本全自动引擎</label>
          <label style="margin-left:14px;"><input type="checkbox" id="arc-lock-preview" ${lock.locked ? 'checked' : ''}/> 🔒 锁定下方手动修改的注入内容</label>
          <button class="arc-btn primary" id="arc-save-preview">💾 保存预览覆写并立即生效</button>
        </div>
        <div class="arc-card" style="font-size:12px;color:#94a3b8;">${escapeHtml(diagSummary)}</div>
        <div class="arc-card">
          <div style="margin-bottom:6px;font-weight:600;">常驻基石槽 (arc_static)</div>
          <textarea class="arc-textarea" id="arc-static-ta">${escapeHtml(lock.locked ? lock.staticText : lastCompiledSnapshot.staticPrompt)}</textarea>
        </div>
        <div class="arc-card">
          <div style="margin-bottom:6px;font-weight:600;">近因动态场记槽 (@D${gs.injectionDepth} · arc_dynamic)</div>
          <textarea class="arc-textarea" id="arc-dynamic-ta">${escapeHtml(lock.locked ? lock.dynamicText : lastCompiledSnapshot.dynamicPrompt)}</textarea>
        </div>
      `;
    } else if (activeTab === 'events') {
      body.innerHTML = `
        <div class="arc-toolbar">
          <select class="arc-select" id="arc-evt-cat">
            <option value="ALL">全部分类</option>
            ${store.categories.map(c => `<option value="${escapeHtml(c)}" ${categoryFilter === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
          <input class="arc-input" id="arc-evt-search" placeholder="搜索事件/人物/地点..." value="${escapeHtml(searchQuery)}"/>
          <button class="arc-btn primary" id="arc-add-evt">＋ 手动补录定死事件</button>
        </div>
        <table class="arc-table">
          <thead><tr><th>ID / 楼层</th><th>分类</th><th>事件事实摘要（点击直接修改）</th><th>知情者 / 状态</th><th>操作</th></tr></thead>
          <tbody>
            ${eventsFiltered.map(e => `
              <tr>
                <td><strong>${escapeHtml(e.id)}</strong><br/><span class="arc-tag">#${e.floor_hint ?? 0}楼</span></td>
                <td>${escapeHtml(e.category)}</td>
                <td>
                  <input class="arc-input arc-evt-edit" data-id="${escapeHtml(e.id)}" style="width:100%" value="${escapeHtml(e.summary)}"/>
                  ${(e.quotes || []).map(q => `<div class="arc-quote">「${escapeHtml(q.text)}」</div>`).join('')}
                </td>
                <td>
                  <div style="font-size:12px;color:#94a3b8;">知情: ${escapeHtml((e.known_by || []).join(', ') || '全员')}</div>
                  ${e.pinned || e.autoPinned ? '<span class="arc-tag ok">📌 常驻</span>' : ''}
                  ${e.certainty === 'uncertain' ? '<span class="arc-tag warn">⚠️ 存疑隔离</span>' : ''}
                  ${e.superseded_by ? `<span class="arc-tag warn">已更正->${escapeHtml(e.superseded_by)}</span>` : ''}
                </td>
                <td>
                  <button class="arc-btn arc-pin-evt" data-id="${escapeHtml(e.id)}">${e.pinned ? '取消常驻' : '📌常驻'}</button>
                  <button class="arc-btn danger arc-del-evt" data-id="${escapeHtml(e.id)}">删除</button>
                </td>
              </tr>
            `).join('') || '<tr><td colspan="5" style="text-align:center;color:#64748b;">暂无事件记录</td></tr>'}
          </tbody>
        </table>
      `;
    } else if (activeTab === 'threads') {
      body.innerHTML = `
        <div class="arc-toolbar">
          <button class="arc-btn primary" id="arc-add-thread">＋ 亲手埋入新伏笔 / 未完之事</button>
        </div>
        <table class="arc-table">
          <thead><tr><th>ID / 类型</th><th>未完原委 / 心结内容</th><th>预期推进或消解条件</th><th>状态</th><th>导演控制</th></tr></thead>
          <tbody>
            ${state.threads.map(t => `
              <tr>
                <td><strong>${escapeHtml(t.id)}</strong><br/><span class="arc-tag">${escapeHtml(t.kind)}</span></td>
                <td><input class="arc-input arc-th-ctx" data-id="${escapeHtml(t.id)}" style="width:100%" value="${escapeHtml(t.context)}"/></td>
                <td><input class="arc-input arc-th-cond" data-id="${escapeHtml(t.id)}" style="width:100%" value="${escapeHtml(t.resolve_condition || '')}"/></td>
                <td><span class="arc-tag ${t.status === 'armed' ? 'warn' : t.status === 'resolved' ? 'ok' : ''}">${escapeHtml(t.status)}</span></td>
                <td>
                  <button class="arc-btn primary arc-arm-th" data-id="${escapeHtml(t.id)}">${t.status === 'armed' ? '取消推进' : '🎯下轮推进'}</button>
                  <button class="arc-btn arc-resolve-th" data-id="${escapeHtml(t.id)}">✅完结</button>
                </td>
              </tr>
            `).join('') || '<tr><td colspan="5" style="text-align:center;color:#64748b;">暂无未完伏笔或心结</td></tr>'}
          </tbody>
        </table>
      `;
    } else if (activeTab === 'chars') {
      const chars = Object.values(state.characters || {});
      body.innerHTML = chars.length === 0
        ? '<div class="arc-card">尚未建档角色（发送第一条消息后将自动引导建档）。</div>'
        : chars.map(c => `
          <div class="arc-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <div>
                <strong style="font-size:15px;">${escapeHtml(c.name)}</strong>
                <span class="arc-tag">${escapeHtml((c.aliases || []).join(' / ') || '无别名')}</span>
                <button class="arc-btn arc-char-scene" data-id="${escapeHtml(c.id)}">${c.in_scene ? '🟢 在场（点击退场）' : '⚪ 退场（点击入场）'}</button>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
              <div>表层防御姿态：<input class="arc-input arc-char-mask" data-id="${escapeHtml(c.id)}" style="width:100%" value="${escapeHtml(c.mask)}"/></div>
              <div>底层真实诉求：<input class="arc-input arc-char-desire" data-id="${escapeHtml(c.id)}" style="width:100%" value="${escapeHtml(c.desire)}"/></div>
            </div>
            <div style="margin-bottom:6px;font-size:12px;color:#cbd5e1;">
              <strong>情感阶段轨迹：</strong>
              ${(c.stages || []).map(s => `<span class="arc-tag">${escapeHtml(s.label)} (${escapeHtml(s.from_event || '初始')})</span>`).join(' ➔ ') || '初始阶段'}
            </div>
            <div style="margin-bottom:6px;font-size:12px;color:#cbd5e1;">
              <strong>专属相处默契 (${(c.shared_dynamics || []).length}/8)：</strong> ${escapeHtml((c.shared_dynamics || []).join(' ； ') || '待剧情沉淀')}
            </div>
            <div style="font-size:12px;color:#94a3b8;">
              <strong>隐式习惯（需≥2次证据激活）：</strong>
              ${(c.habits || []).map(h => `[${escapeHtml(h.stimulus)} ➔ ${escapeHtml(h.behavior)} | 证据:${h.evidence?.length || 0}次]`).join(' ； ') || '暂无'}
            </div>
          </div>
        `).join('');
    } else if (activeTab === 'table') {
      const cols = state.stateTable?.columns || [];
      const mvuBind = state.stateTable?.mvuBind || {};
      body.innerHTML = `
        <div class="arc-toolbar">
          <span>当前模板：<strong>${escapeHtml(state.stateTable?.name || '')}</strong></span>
          <select class="arc-select" id="arc-tpl-switch">
            ${Object.values(PRESET_TABLE_TEMPLATES).map(t => `<option value="${t.id}" ${store.stateTableSchema?.templateId === t.id ? 'selected' : ''}>切换模板：${t.name}</option>`).join('')}
          </select>
        </div>
        <table class="arc-table">
          <thead>
            <tr>
              ${cols.map(c => `<th>${escapeHtml(c.label)}</th>`).join('')}
              <th>锁定保护</th>
            </tr>
          </thead>
          <tbody>
            ${(state.stateTable?.rows || []).map(r => `
              <tr>
                ${cols.map(c => {
                  const cellKey = `${r.id}.${c.key}`;
                  const boundPath = mvuBind[cellKey];
                  const isLocked = store.overrides.lockedCells?.[cellKey] !== undefined;
                  return `<td>
                    <input class="arc-input arc-cell-edit" data-row="${escapeHtml(r.id)}" data-col="${escapeHtml(c.key)}" style="width:100%" value="${escapeHtml(r.cells?.[c.key] || '')}" ${boundPath ? 'disabled title="由MVU实时只读同步"' : ''}/>
                    ${boundPath ? `<div style="font-size:11px;color:#818cf8;">MVU: ${escapeHtml(boundPath)}</div>` : ''}
                    ${isLocked ? '<span class="arc-tag warn">🔒已锁</span>' : ''}
                  </td>`;
                }).join('')}
                <td><button class="arc-btn arc-lock-row" data-row="${escapeHtml(r.id)}">🔒切换行锁</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    } else if (activeTab === 'settings') {
      body.innerHTML = `
        <div class="arc-card">
          <div style="font-weight:600;margin-bottom:8px;">🔌 副 API 双主通道设置（填好一次即全自动静默运行）</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div>
              通道模式：
              <select class="arc-select" id="arc-api-channel" style="width:100%">
                <option value="direct" ${gs.retrieverApi.channel === 'direct' ? 'selected' : ''}>独立 OpenAI 兼容直连 (推荐，与主API物理隔离)</option>
                <option value="profile" ${gs.retrieverApi.channel === 'profile' ? 'selected' : ''}>复用酒馆 Connection Profile 连接预设</option>
              </select>
            </div>
            <div>模型名称 / Profile ID：<input class="arc-input" id="arc-api-model" style="width:100%" value="${escapeHtml(gs.retrieverApi.channel === 'profile' ? gs.retrieverApi.profileId : gs.retrieverApi.model)}"/></div>
            <div>API Base URL (直连模式)：<input class="arc-input" id="arc-api-url" style="width:100%" placeholder="https://api.example.com/v1" value="${escapeHtml(gs.retrieverApi.baseUrl)}"/></div>
            <div>API Key (直连模式)：<input class="arc-input" type="password" id="arc-api-key" style="width:100%" value="${escapeHtml(gs.retrieverApi.apiKey)}"/></div>
          </div>
          <div class="arc-toolbar" style="margin-top:10px;">
            <button class="arc-btn primary" id="arc-save-api">💾 保存连接配置</button>
            <button class="arc-btn" id="arc-export-json">📤 导出独立记忆包 (.json)</button>
            <button class="arc-btn" id="arc-import-json">📥 导入记忆包 (.json)</button>
            <span id="arc-api-status" style="font-size:12px;color:#94a3b8;"></span>
          </div>
        </div>
        <div class="arc-card">
          <div style="font-weight:600;margin-bottom:8px;">🧪 规格书第六章：酒馆宿主 5 项底层技术点真机自检</div>
          <button class="arc-btn primary" id="arc-run-host-check">▶️ 运行真机环境自检</button>
          <pre id="arc-host-check-out" style="margin-top:8px;font-size:12px;color:#cbd5e1;white-space:pre-wrap;">点击上方按钮检测当前酒馆实例的拦截注入、连接预设、Swipe结构、MVU接口及元数据写入耗时。</pre>
        </div>
      `;
    }

    // Bind interactive handlers
    backdrop.querySelector('#arc-close-modal')?.addEventListener('click', () => backdrop.remove());
    backdrop.querySelector('#arc-abort-now')?.addEventListener('click', () => {
      runtimeStatus.activeController?.abort();
      backdrop.remove();
    });
    backdrop.querySelectorAll('.arc-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        render();
      });
    });

    backdrop.querySelector('#arc-save-preview')?.addEventListener('click', async () => {
      gs.enabled = Boolean(backdrop.querySelector('#arc-enable-toggle')?.checked);
      const isLocked = Boolean(backdrop.querySelector('#arc-lock-preview')?.checked);
      store.overrides.previewLock = {
        locked: isLocked,
        staticText: backdrop.querySelector('#arc-static-ta')?.value || '',
        dynamicText: backdrop.querySelector('#arc-dynamic-ta')?.value || '',
      };
      saveGlobalSettings();
      await persistChatStore();
      await refreshDerivedStateAndPrompt();
      render();
    });

    backdrop.querySelector('#arc-evt-cat')?.addEventListener('change', e => {
      categoryFilter = e.target.value;
      render();
    });
    backdrop.querySelector('#arc-evt-search')?.addEventListener('input', e => {
      searchQuery = e.target.value;
      render();
    });
    backdrop.querySelector('#arc-add-evt')?.addEventListener('click', async () => {
      const newId = generateShortUid('evt_manual');
      store.overrides.manualEvents.push({
        id: newId,
        category: categoryFilter === 'ALL' ? '情感互动' : categoryFilter,
        floor_hint: state.latestFloor,
        summary: '新手动补录记忆（点击此处编辑内容）',
        actors: [],
        known_by: [],
        quotes: [],
        cues: { entities: [], motifs: [] },
        importance: 4,
        pinned: true,
        certainty: 'confirmed',
      });
      await persistChatStore();
      const refreshed = await refreshDerivedStateAndPrompt();
      if (refreshed) Object.assign(state, refreshed.derived);
      render();
    });
    backdrop.querySelectorAll('.arc-evt-edit').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.dataset.id;
        store.overrides.events[id] = { ...(store.overrides.events[id] || {}), summary: inp.value };
        store.overrides.lockedEventIds[id] = true;
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });
    backdrop.querySelectorAll('.arc-pin-evt').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const curr = state.events.find(x => x.id === id);
        store.overrides.pinnedEventIds[id] = !curr?.pinned;
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });
    backdrop.querySelectorAll('.arc-del-evt').forEach(btn => {
      btn.addEventListener('click', async () => {
        store.overrides.events[btn.dataset.id] = { _deleted: true };
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });

    backdrop.querySelector('#arc-add-thread')?.addEventListener('click', async () => {
      store.overrides.manualThreads.push({
        id: generateShortUid('th_manual'),
        kind: 'unfinished_action',
        owners: [],
        opened_floor: state.latestFloor,
        importance: 4,
        context: '新埋入的未完伏笔',
        resolve_condition: '两人独处时',
        status: 'open',
      });
      await persistChatStore();
      const refreshed = await refreshDerivedStateAndPrompt();
      if (refreshed) Object.assign(state, refreshed.derived);
      render();
    });
    backdrop.querySelectorAll('.arc-th-ctx').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.dataset.id;
        store.overrides.threads[id] = { ...(store.overrides.threads[id] || {}), context: inp.value };
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });
    backdrop.querySelectorAll('.arc-th-cond').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.dataset.id;
        store.overrides.threads[id] = { ...(store.overrides.threads[id] || {}), resolve_condition: inp.value };
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });
    backdrop.querySelectorAll('.arc-arm-th').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const curr = state.threads.find(x => x.id === id);
        const nextStatus = curr?.status === 'armed' ? 'open' : 'armed';
        store.overrides.threads[id] = { ...(store.overrides.threads[id] || {}), status: nextStatus };
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });
    backdrop.querySelectorAll('.arc-resolve-th').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        store.overrides.threads[id] = { ...(store.overrides.threads[id] || {}), status: 'resolved' };
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });

    backdrop.querySelectorAll('.arc-char-mask').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.dataset.id;
        store.overrides.characters[id] = { ...(store.overrides.characters[id] || {}), mask: inp.value };
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });
    backdrop.querySelectorAll('.arc-char-desire').forEach(inp => {
      inp.addEventListener('change', async () => {
        const id = inp.dataset.id;
        store.overrides.characters[id] = { ...(store.overrides.characters[id] || {}), desire: inp.value };
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });
    backdrop.querySelectorAll('.arc-char-scene').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const curr = state.characters?.[id];
        store.overrides.characters[id] = { ...(store.overrides.characters[id] || {}), in_scene: !curr?.in_scene };
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });

    backdrop.querySelector('#arc-tpl-switch')?.addEventListener('change', async e => {
      const tpl = PRESET_TABLE_TEMPLATES[e.target.value];
      if (!tpl) return;
      store.stateTableSchema.templateId = tpl.id;
      store.stateTableSchema.name = tpl.name;
      store.stateTableSchema.columns = structuredClone(tpl.columns);
      store.overrides.tableRows = null;
      await persistChatStore();
      const refreshed = await refreshDerivedStateAndPrompt();
      if (refreshed) Object.assign(state, refreshed.derived);
      render();
    });
    backdrop.querySelectorAll('.arc-lock-row').forEach(btn => {
      btn.addEventListener('click', async () => {
        const rowId = btn.dataset.row;
        const row = (state.stateTable?.rows || []).find(r => r.id === rowId);
        if (!row) return;
        const cols = state.stateTable?.columns || [];
        const anyLocked = cols.some(c => store.overrides.lockedCells?.[`${rowId}.${c.key}`] !== undefined);
        for (const c of cols) {
          const cellKey = `${rowId}.${c.key}`;
          if (anyLocked) delete store.overrides.lockedCells[cellKey];
          else store.overrides.lockedCells[cellKey] = row.cells?.[c.key] || '';
        }
        await persistChatStore();
        const refreshed = await refreshDerivedStateAndPrompt();
        if (refreshed) Object.assign(state, refreshed.derived);
        render();
      });
    });
    backdrop.querySelectorAll('.arc-cell-edit').forEach(inp => {
      inp.addEventListener('change', async () => {
        const cellKey = `${inp.dataset.row}.${inp.dataset.col}`;
        store.overrides.lockedCells[cellKey] = inp.value;
        await persistChatStore();
        await refreshDerivedStateAndPrompt();
      });
    });

    backdrop.querySelector('#arc-save-api')?.addEventListener('click', () => {
      const ch = backdrop.querySelector('#arc-api-channel').value;
      const modVal = backdrop.querySelector('#arc-api-model').value.trim();
      gs.retrieverApi.channel = ch;
      if (ch === 'profile') gs.retrieverApi.profileId = modVal;
      else gs.retrieverApi.model = modVal;
      gs.retrieverApi.baseUrl = backdrop.querySelector('#arc-api-url').value.trim();
      gs.retrieverApi.apiKey = backdrop.querySelector('#arc-api-key').value.trim();
      saveGlobalSettings();
      const stEl = backdrop.querySelector('#arc-api-status');
      if (stEl) stEl.textContent = '✅ 已保存';
    });

    backdrop.querySelector('#arc-export-json')?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `arc-ledger-pack-${Date.now()}.json`;
      a.click();
    });

    backdrop.querySelector('#arc-import-json')?.addEventListener('click', () => {
      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.json';
      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const stEl = backdrop.querySelector('#arc-api-status');
        try {
          const parsed = validateImportedLedgerPack(await file.text());
          const ctx = getSTContext();
          if (ctx?.chatMetadata) {
            ctx.chatMetadata[MODULE_KEY] = parsed;
            await persistChatStore();
            await refreshDerivedStateAndPrompt();
            backdrop.remove();
            openWorkbenchModal();
          }
        } catch (err) {
          if (stEl) stEl.textContent = `❌ 导入失败：${err.message}`;
        }
      };
      fileInput.click();
    });

    backdrop.querySelector('#arc-run-host-check')?.addEventListener('click', async () => {
      const out = backdrop.querySelector('#arc-host-check-out');
      const ctx = getSTContext();
      const checks = [];
      checks.push(`1. setExtensionPrompt 可用性: ${typeof ctx?.setExtensionPrompt === 'function' ? '✅ 支持（否则自动启用临时消息兜底）' : '⚠️ 未暴露，已启用 chat 临时注入兜底'}`);
      const hasConnMgr = Boolean(ctx?.ConnectionManagerRequestService || globalThis?.ConnectionManagerRequestService);
      checks.push(`2. ConnectionManagerRequestService 通道: ${hasConnMgr ? '✅ 可直接调用连接预设' : 'ℹ️ 当前未启用，请使用独立 OpenAI 直连模式'}`);
      const sampleMsg = ctx?.chat?.[ctx.chat.length - 1];
      checks.push(`3. Swipe 数组读取与持久化 extra.arc_branch_uids: ${sampleMsg ? `✅ 正常 (swipes=${sampleMsg.swipes?.length ?? 1})` : 'ℹ️ 当前聊天为空'}`);
      const mvuCheck = await detectMVUEnvironment({ chat: ctx?.chat, chatMetadata: ctx?.chatMetadata });
      checks.push(`4. MVU 变量环境探测: ${mvuCheck.detected ? `✅ 已识别 (${mvuCheck.source})` : 'ℹ️ 当前为普通非 MVU 卡'}`);
      const t0 = performance.now();
      const serializedBytes = new TextEncoder().encode(JSON.stringify(store)).length;
      const dt = (performance.now() - t0).toFixed(2);
      checks.push(`5. 当前记忆日志体积与序列化耗时: ${(serializedBytes / 1024).toFixed(1)} KB / ${dt} ms`);
      out.textContent = checks.join('\n');
    });
  };

  document.body.appendChild(backdrop);
  render();
}

/* ---------------- Extension Lifecycle Initialization ---------------- */

function mountExtensionUI() {
  if (document.getElementById('arc-ledger-topbar-badge')) return;
  const badge = document.createElement('div');
  badge.id = 'arc-ledger-topbar-badge';
  badge.innerHTML = `<span class="arc-dot"></span><span class="arc-badge-text">弧光账本 · 就绪</span>`;
  badge.addEventListener('click', openWorkbenchModal);

  const topBar = document.getElementById('top-settings-holder') || document.body;
  topBar.appendChild(badge);

  const extensionsMenu = document.getElementById('extensionsMenu');
  if (extensionsMenu && !document.getElementById('arc-ledger-wand-item')) {
    const item = document.createElement('div');
    item.id = 'arc-ledger-wand-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.innerHTML = `<span>📖</span><span>弧光账本 (ArcLedger)</span>`;
    item.addEventListener('click', openWorkbenchModal);
    extensionsMenu.appendChild(item);
  }
}

function validateImportedLedgerPack(rawText) {
  let parsed;
  try {
    parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch {
    throw new Error('文件内容不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('记忆包根结构必须为 JSON 对象');
  }
  if (!parsed.ops || typeof parsed.ops !== 'object' || Array.isArray(parsed.ops)) {
    throw new Error('缺少有效的 ops 字段，不是有效的弧光账本记忆包');
  }
  const base = createEmptyLedgerStore();
  return {
    ...base,
    ...parsed,
    overrides: { ...base.overrides, ...(parsed.overrides || {}) },
    stateTableSchema: { ...base.stateTableSchema, ...(parsed.stateTableSchema || {}) },
  };
}

function initExtension() {
  const initCtx = getSTContext();
  if (!initCtx?.eventSource) return;

  if (typeof document !== 'undefined') {
    mountExtensionUI();
  }
  const { eventSource, event_types } = initCtx;

  const syncEvents = [
    event_types.CHAT_CHANGED,
    event_types.MESSAGE_SWIPED,
    event_types.MESSAGE_DELETED,
    event_types.MESSAGE_EDITED,
    event_types.MESSAGE_RECEIVED,
    event_types.GENERATION_ENDED,
  ].filter(Boolean);

  for (const evtName of syncEvents) {
    eventSource.on(evtName, () => {
      const liveCtx = getSTContext();
      if (liveCtx?.chat) purgeEphemeralMessages(liveCtx.chat);
      if (evtName === event_types.CHAT_CHANGED) {
        runtimeStatus.activeController?.abort();
        for (const ac of archivistControllers) ac.abort();
        archivistControllers.clear();
        lastRetrievalSnapshot = null;
        lastGroupTurnCache = { chatId: null, userBranchUid: null, retrieval: null };
      }
      refreshDerivedStateAndPrompt();
    });
  }

  if (event_types.GENERATION_STOPPED) {
    eventSource.on(event_types.GENERATION_STOPPED, () => {
      const liveCtx = getSTContext();
      if (liveCtx?.chat) purgeEphemeralMessages(liveCtx.chat);
      runtimeStatus.activeController?.abort();
      updateTopbarBadge('idle', '已中止');
    });
  }

  refreshDerivedStateAndPrompt();
}

async function awaitPendingArchivist() {
  await Promise.allSettled(Array.from(pendingArchivistPromises));
}

function resetRuntimeForTests() {
  runtimeStatus.activeController?.abort();
  for (const ac of archivistControllers) ac.abort();
  archivistControllers.clear();
  inFlightArchiveUids.clear();
  pendingArchivistPromises.clear();
  lastRetrievalSnapshot = null;
  lastGroupTurnCache = { chatId: null, userBranchUid: null, retrieval: null };
  lastCompiledSnapshot = { staticPrompt: '', dynamicPrompt: '', totalTokens: 0, budget: 1800 };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(initExtension, 300));
  } else {
    setTimeout(initExtension, 300);
  }
}

export {
  evaluateMemoryProbes,
  initExtension,
  triggerParallelArchivist,
  refreshDerivedStateAndPrompt,
  awaitPendingArchivist,
  resetRuntimeForTests,
  validateImportedLedgerPack,
};
