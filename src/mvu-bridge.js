/**
 * MVU (MagVarUpdate) Non-Invasive Read-Only Bridge (v5.2)
 * 1. Detects stat_data across TavernHelper, message.variables, chatMetadata, World Info [InitVar], or <UpdateVariable>.
 * 2. Verifies JSONPaths locally so invalid AI-suggested paths never corrupt tables.
 * 3. Syncs bound cells & character in_scene flags in <1ms and computes turn-to-turn MVU deltas.
 */

export function resolveJsonPath(rootObj, rawPath) {
  if (!rootObj || typeof rootObj !== 'object' || !rawPath) {
    return { exists: false, value: undefined };
  }
  const normalized = String(rawPath)
    .trim()
    .replace(/^stat_data\./, '')
    .replace(/\[(\d+|\*)\]/g, '.$1');

  if (!normalized || normalized === 'stat_data') {
    return { exists: true, value: rootObj };
  }

  const parts = normalized.split('.').filter(Boolean);
  let curr = rootObj;
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i];
    if (curr === null || curr === undefined || typeof curr !== 'object') {
      return { exists: false, value: undefined };
    }
    if (key === '*' && Array.isArray(curr)) {
      const restPath = parts.slice(i + 1).join('.');
      if (!restPath) return { exists: true, value: curr };
      const mapped = curr
        .map(item => resolveJsonPath(item, restPath))
        .filter(r => r.exists)
        .map(r => r.value);
      return { exists: mapped.length > 0, value: mapped };
    }
    if (!(key in curr)) {
      return { exists: false, value: undefined };
    }
    curr = curr[key];
  }
  return { exists: true, value: curr };
}

export function extractStatDataFromMessage(message, swipeIdOverride = undefined) {
  if (!message || typeof message !== 'object') return null;
  const swipeId = swipeIdOverride !== undefined ? swipeIdOverride : (message.swipe_id ?? 0);

  // Pattern 1: message.variables[swipeId].stat_data (TavernHelper / MVU standard per-swipe storage)
  if (Array.isArray(message.variables)) {
    if (message.variables[swipeId]?.stat_data && typeof message.variables[swipeId].stat_data === 'object') {
      return message.variables[swipeId].stat_data;
    }
    if (message.variables[0]?.stat_data && typeof message.variables[0].stat_data === 'object') {
      return message.variables[0].stat_data;
    }
    for (let i = message.variables.length - 1; i >= 0; i--) {
      if (message.variables[i]?.stat_data && typeof message.variables[i].stat_data === 'object') {
        return message.variables[i].stat_data;
      }
    }
  }
  // Pattern 2: message.variables.stat_data or numeric-keyed object form
  if (message.variables && !Array.isArray(message.variables)) {
    if (message.variables.stat_data && typeof message.variables.stat_data === 'object') {
      return message.variables.stat_data;
    }
    if (message.variables[String(swipeId)]?.stat_data && typeof message.variables[String(swipeId)].stat_data === 'object') {
      return message.variables[String(swipeId)].stat_data;
    }
    if (message.variables['0']?.stat_data && typeof message.variables['0'].stat_data === 'object') {
      return message.variables['0'].stat_data;
    }
  }
  // Pattern 3: message.extra.variables.stat_data
  if (message.extra?.variables?.stat_data && typeof message.extra.variables.stat_data === 'object') {
    return message.extra.variables.stat_data;
  }
  return null;
}

/**
 * Probes all 3 signal channels to detect whether the active card/chat uses MVU.
 */
export async function detectMVUEnvironment({ chat = [], chatMetadata = {}, worldInfoEntries = [], globalScope = globalThis } = {}) {
  let latestStatData = null;
  let source = null;

  // 1. Check TavernHelper runtime API if present
  try {
    if (globalScope?.TavernHelper && typeof globalScope.TavernHelper.getVariables === 'function') {
      let msgVars = null;
      try {
        msgVars = await globalScope.TavernHelper.getVariables({ type: 'message', message_id: 'latest' });
      } catch {
        // fallback below
      }
      if (!msgVars?.stat_data) {
        try {
          msgVars = await globalScope.TavernHelper.getVariables({ type: 'message' });
        } catch {
          // ignore
        }
      }
      if (msgVars?.stat_data && typeof msgVars.stat_data === 'object') {
        latestStatData = msgVars.stat_data;
        source = 'TavernHelper.message';
      } else {
        const chatVars = await globalScope.TavernHelper.getVariables({ type: 'chat' });
        if (chatVars?.stat_data && typeof chatVars.stat_data === 'object') {
          latestStatData = chatVars.stat_data;
          source = 'TavernHelper.chat';
        }
      }
    }
  } catch {
    // Non-fatal: continue probing local structures
  }

  // 2. Walk visible chat messages backwards for embedded variables.stat_data
  if (!latestStatData && Array.isArray(chat)) {
    for (let i = chat.length - 1; i >= 0; i--) {
      const sd = extractStatDataFromMessage(chat[i]);
      if (sd && typeof sd === 'object') {
        latestStatData = sd;
        source = `chat[${i}].variables`;
        break;
      }
    }
  }

  // 3. Check chatMetadata.variables.stat_data
  if (!latestStatData && chatMetadata?.variables?.stat_data) {
    latestStatData = chatMetadata.variables.stat_data;
    source = 'chatMetadata.variables';
  }

  // 4. Static World Info [InitVar] / [mvu_update] / UpdateVariable check
  const hasInitVarLore = Array.isArray(worldInfoEntries) && worldInfoEntries.some(entry => {
    const comment = String(entry?.comment || entry?.name || entry?.uid || '');
    const content = String(entry?.content || '');
    return (
      comment.includes('[InitVar]') ||
      comment.includes('[mvu_update]') ||
      comment.includes('MVU变量') ||
      content.includes('registerVariableSchema') ||
      content.includes('stat_data')
    );
  });

  // 5. Fallback scan for <UpdateVariable> tag in recent messages
  const hasUpdateTag = Array.isArray(chat) && chat.slice(-10).some(m => {
    const txt = Array.isArray(m?.swipes) ? m.swipes[m.swipe_id ?? 0] : m?.mes;
    return typeof txt === 'string' && txt.includes('<UpdateVariable>');
  });

  const detected = Boolean(latestStatData || hasInitVarLore || hasUpdateTag);
  return {
    detected,
    source: source || (hasInitVarLore ? 'worldInfo.[InitVar]' : hasUpdateTag ? 'message.<UpdateVariable>' : null),
    statData: latestStatData,
    hasInitVarLore,
  };
}

/**
 * Validates AI-generated mvu_bind mappings against an actual stat_data sample.
 * Strips invalid paths so broken bindings never pollute the state table.
 */
export function validateMvuBindings(proposedBindings, statDataSample) {
  const valid = {};
  const rejected = [];
  if (!proposedBindings || typeof proposedBindings !== 'object' || !statDataSample) {
    return { valid, rejected };
  }
  for (const [colKey, jsonPath] of Object.entries(proposedBindings)) {
    const res = resolveJsonPath(statDataSample, jsonPath);
    if (res.exists) {
      valid[colKey] = jsonPath;
    } else {
      rejected.push({ colKey, jsonPath });
    }
  }
  return { valid, rejected };
}

export function formatMvuCellValue(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    return val
      .map(item => {
        if (item && typeof item === 'object') {
          const label = item.name || item.title || item.id || JSON.stringify(item);
          const count = item.count !== undefined ? `×${item.count}` : '';
          return `${label}${count}`;
        }
        return String(item);
      })
      .join('、');
  }
  return JSON.stringify(val);
}

/**
 * Computes flat human-readable diffs between two stat_data objects so the Archivist
 * can anchor emotional changes to exact stat shifts (e.g., Affection 40 -> 25).
 */
export function computeMvuDeltas(prevStat, currStat, prefix = '') {
  const deltas = [];
  if (!prevStat || !currStat || typeof prevStat !== 'object' || typeof currStat !== 'object') {
    return deltas;
  }

  const keys = new Set([...Object.keys(prevStat), ...Object.keys(currStat)]);
  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const a = prevStat[key];
    const b = currStat[key];

    if (a === b) continue;

    const aIsPlainObj = a && typeof a === 'object' && !Array.isArray(a);
    const bIsPlainObj = b && typeof b === 'object' && !Array.isArray(b);

    if (aIsPlainObj && bIsPlainObj) {
      deltas.push(...computeMvuDeltas(a, b, path));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      let deltaNote = '';
      if (typeof a === 'number' && typeof b === 'number') {
        const diff = b - a;
        deltaNote = ` (${diff >= 0 ? '+' : ''}${Number(diff.toFixed(2))})`;
      }
      deltas.push({
        path,
        before: a,
        after: b,
        formatted: `${path}: ${formatMvuCellValue(a)} -> ${formatMvuCellValue(b)}${deltaNote}`,
      });
    }
  }
  return deltas;
}
