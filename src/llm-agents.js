/**
 * Secondary LLM Agents, Schema Sanitizer & Dual-Channel Transport Layer (v0.5.3)
 *
 * Fixes vs v0.5.2:
 * - customTransport now runs INSIDE the unified retry / exponential-backoff / timeout / raceGuard loop.
 * - Strict runtime schema sanitization on all LLM responses (malformed types, invalid categories/kinds,
 *   missing IDs, primitive roots).
 * - Write-time ID uniqueness remapping via collectIssuedIds + remapOpIdsForUniqueness.
 * - Dormant threads with strong contextual match are surfaced to Retriever LLM so they can wake back up.
 * - AssertionErrors in test probes are never silently swallowed by fallback try/catch.
 */

import { annotateMessagesForExtraction, verifyAndResolveQuotes, generateShortUid } from './message-key.js';
import {
  buildCompactEventCatalog,
  localRetrieve,
  extractSearchGrams,
  scoreQueryOverlap,
} from './local-search.js';
import { validateMvuBindings } from './mvu-bridge.js';
import {
  DEFAULT_EVENT_CATEGORIES,
  collectIssuedIds,
  remapOpIdsForUniqueness,
} from './fold-engine.js';

const VALID_THREAD_KINDS = new Set([
  'unfinished_action',
  'interrupted_talk',
  'promise',
  'mystery',
  'emotional_knot',
]);
const VALID_THREAD_UPDATE_STATUS = new Set(['resolved', 'dropped', 'dormant', 'open']);

export const FOXFOLIO_ENVELOPE_OPEN = '<foxfolio_json>';
export const FOXFOLIO_ENVELOPE_CLOSE = '</foxfolio_json>';
export const FOXFOLIO_ENVELOPE_RULE =
  '【输出格式硬性规范】最终 JSON 必须完整包裹在 <foxfolio_json> 与 </foxfolio_json> 标签之间；标签外不要输出多余说明，也不要截断闭合标签 </foxfolio_json>。';

const TRUNCATED_FINISH_REASONS = new Set(['length', 'max_tokens', 'stream_interrupted', 'incomplete']);

/**
 * Throws a non-retryable truncation error if the LLM response ended prematurely
 * (token limit hit or SSE stream dropped before completion), preventing partial writes.
 */
export function assertNotTruncated(choice, role = 'llm') {
  if (!choice || typeof choice !== 'object') return;
  const reason = String(choice.finishReason || choice.finish_reason || '').trim().toLowerCase();
  if (TRUNCATED_FINISH_REASONS.has(reason)) {
    throw new Error(`LLM_OUTPUT_TRUNCATED: ${role} 回复被截断 (finish_reason=${reason})，已拒绝写入以防数据损坏`);
  }
}

/**
 * Extracts the first top-level balanced JSON object starting at firstBrace,
 * respecting quoted strings and escape sequences. Throws LLM_OUTPUT_TRUNCATED
 * if braces/brackets/strings remain unclosed at EOF.
 */
function extractBalancedJsonObject(str, firstBrace) {
  let inString = false;
  let escaped = false;
  let curlyDepth = 0;
  let squareDepth = 0;

  for (let i = firstBrace; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      curlyDepth += 1;
    } else if (ch === '}') {
      curlyDepth -= 1;
      if (curlyDepth === 0 && squareDepth === 0) {
        return str.slice(firstBrace, i + 1);
      }
      if (curlyDepth < 0) {
        throw new Error('LLM_FORMAT_INVALID: JSON 花括号不匹配，拒绝写入');
      }
    } else if (ch === '[') {
      squareDepth += 1;
    } else if (ch === ']') {
      squareDepth -= 1;
      if (squareDepth < 0) {
        throw new Error('LLM_FORMAT_INVALID: JSON 方括号不匹配，拒绝写入');
      }
    }
  }

  throw new Error('LLM_OUTPUT_TRUNCATED: JSON 对象或字符串未闭合，输出已截断，拒绝写入');
}

export function parseRobustJson(rawOutput, options = {}) {
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) return rawOutput;
  const requireEnvelope = Boolean(options?.requireEnvelope);
  let s = String(rawOutput ?? '').trim();
  if (!s) throw new Error('LLM_FORMAT_INVALID: Empty LLM response');

  // Strip complete reasoning blocks; reject unclosed reasoning blocks as truncated output.
  s = s.replace(/<(think|thought)>[\s\S]*?<\/\1>/gi, '').trim();
  if (/<(think|thought)>/i.test(s)) {
    throw new Error('LLM_OUTPUT_TRUNCATED: 模型思考块 <think> 未闭合即中断，已拒绝写入');
  }

  // Project-specific envelope: <foxfolio_json>...</foxfolio_json>
  const lower = s.toLowerCase();
  const openIdx = lower.indexOf(FOXFOLIO_ENVELOPE_OPEN);
  const closeIdx = lower.lastIndexOf(FOXFOLIO_ENVELOPE_CLOSE);
  if (openIdx !== -1) {
    if (closeIdx === -1 || closeIdx < openIdx) {
      throw new Error('LLM_OUTPUT_TRUNCATED: 检测到 <foxfolio_json> 但缺少闭合标签 </foxfolio_json>，输出已截断，拒绝写入');
    }
    s = s.slice(openIdx + FOXFOLIO_ENVELOPE_OPEN.length, closeIdx).trim();
  } else if (requireEnvelope) {
    throw new Error('LLM_FORMAT_INVALID: 缺少项目专属格式标签 <foxfolio_json>...</foxfolio_json>，拒绝写入');
  }

  // Handle markdown code fences; detect unclosed fences as truncation.
  if (s.includes('```')) {
    const fenceMatch = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
      s = fenceMatch[1].trim();
    } else {
      throw new Error('LLM_OUTPUT_TRUNCATED: Markdown 代码块未闭合，输出疑似被截断，拒绝写入');
    }
  }

  const firstBrace = s.indexOf('{');
  if (firstBrace === -1) {
    throw new Error('LLM_FORMAT_INVALID: 回复中未找到合法 JSON 对象，拒绝写入');
  }

  const candidate = extractBalancedJsonObject(s, firstBrace);
  const cleaned = candidate.replace(/,\s*([}\]])/g, '$1');
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`LLM_FORMAT_INVALID: JSON 解析失败 (${err?.message || 'SyntaxError'})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_FORMAT_INVALID: LLM JSON root must be an object');
  }
  return parsed;
}

/**
 * Sanitizes untrusted LLM Archivist / Bootstrap JSON so malformed fields never corrupt store state.
 */
export function sanitizeOpPayload(raw, allowedCategories = DEFAULT_EVENT_CATEGORIES) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid op payload: expected plain object');
  }
  const catSet = new Set(Array.isArray(allowedCategories) && allowedCategories.length ? allowedCategories : DEFAULT_EVENT_CATEGORIES);
  const strArr = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);

  const new_events = (Array.isArray(raw.new_events) ? raw.new_events : [])
    .filter(e => e && typeof e === 'object' && typeof e.summary === 'string' && e.summary.trim())
    .map(e => {
      const cat = typeof e.category === 'string' && catSet.has(e.category.trim()) ? e.category.trim() : '生活点滴';
      const impNum = Number(e.importance);
      return {
        id: typeof e.id === 'string' && e.id.trim() ? e.id.trim() : generateShortUid('evt'),
        category: cat,
        when: typeof e.when === 'string' ? e.when.trim() : '',
        where: typeof e.where === 'string' ? e.where.trim() : '',
        actors: strArr(e.actors),
        known_by: Array.isArray(e.known_by) ? strArr(e.known_by) : strArr(e.actors),
        summary: e.summary.trim().slice(0, 140),
        quote_refs: Array.isArray(e.quote_refs) ? e.quote_refs : undefined,
        quotes: Array.isArray(e.quotes) ? e.quotes : [],
        cues: {
          entities: strArr(e.cues?.entities),
          motifs: strArr(e.cues?.motifs),
        },
        importance: Number.isFinite(impNum) ? Math.max(1, Math.min(5, Math.round(impNum))) : 3,
        pinned: Boolean(e.pinned),
        from_bootstrap: Boolean(e.from_bootstrap),
      };
    });

  const new_threads = (Array.isArray(raw.new_threads) ? raw.new_threads : [])
    .filter(t => t && typeof t === 'object' && typeof t.context === 'string' && t.context.trim())
    .map(t => {
      const kind = typeof t.kind === 'string' && VALID_THREAD_KINDS.has(t.kind.trim()) ? t.kind.trim() : 'unfinished_action';
      const impNum = Number(t.importance);
      return {
        id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : generateShortUid('th'),
        kind,
        owners: strArr(t.owners),
        opened_by: typeof t.opened_by === 'string' && t.opened_by.trim() ? t.opened_by.trim() : null,
        importance: Number.isFinite(impNum) ? Math.max(1, Math.min(5, Math.round(impNum))) : 3,
        context: t.context.trim().slice(0, 200),
        resolve_condition: typeof t.resolve_condition === 'string' ? t.resolve_condition.trim() : '',
        status: t.status === 'armed' ? 'armed' : 'open',
      };
    });

  const thread_updates = (Array.isArray(raw.thread_updates) ? raw.thread_updates : [])
    .filter(u => u && typeof u === 'object' && typeof u.id === 'string' && u.id.trim())
    .filter(u => VALID_THREAD_UPDATE_STATUS.has(u.status))
    .map(u => ({
      id: u.id.trim(),
      status: u.status,
      resolved_by_event_id: typeof u.resolved_by_event_id === 'string' ? u.resolved_by_event_id.trim() : null,
      note: typeof u.note === 'string' ? u.note.trim() : '',
    }));

  const characters = (Array.isArray(raw.characters) ? raw.characters : [])
    .filter(c => c && typeof c === 'object' && ((typeof c.name === 'string' && c.name.trim()) || (typeof c.id === 'string' && c.id.trim())))
    .map(c => ({
      id: typeof c.id === 'string' && c.id.trim() ? c.id.trim() : undefined,
      name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : c.id.trim(),
      aliases: strArr(c.aliases),
      in_scene: typeof c.in_scene === 'boolean' ? c.in_scene : undefined,
      mask: typeof c.mask === 'string' ? c.mask.trim() : undefined,
      desire: typeof c.desire === 'string' ? c.desire.trim() : undefined,
      new_stage:
        c.new_stage && typeof c.new_stage === 'object' && typeof c.new_stage.label === 'string' && c.new_stage.label.trim()
          ? {
              label: c.new_stage.label.trim(),
              from_event: typeof c.new_stage.from_event === 'string' ? c.new_stage.from_event.trim() : null,
              summary: typeof c.new_stage.summary === 'string' ? c.new_stage.summary.trim() : '',
            }
          : null,
      stages: Array.isArray(c.stages)
        ? c.stages
            .filter(s => s && typeof s === 'object' && typeof s.label === 'string' && s.label.trim())
            .map(s => ({
              label: s.label.trim(),
              from_event: typeof s.from_event === 'string' ? s.from_event.trim() : null,
              summary: typeof s.summary === 'string' ? s.summary.trim() : '',
            }))
        : undefined,
      address_terms: strArr(c.address_terms),
      shared_dynamics: strArr(c.shared_dynamics),
      habits: Array.isArray(c.habits)
        ? c.habits
            .filter(h => h && typeof h === 'object' && typeof h.stimulus === 'string' && typeof h.behavior === 'string')
            .map(h => ({
              id: typeof h.id === 'string' && h.id.trim() ? h.id.trim() : undefined,
              stimulus: h.stimulus.trim(),
              behavior: h.behavior.trim(),
              evidence_event_id: typeof h.evidence_event_id === 'string' ? h.evidence_event_id.trim() : null,
              cooldown: Number.isFinite(Number(h.cooldown)) ? Math.max(1, Number(h.cooldown)) : 6,
            }))
        : [],
    }));

  const table_updates = (Array.isArray(raw.table_updates) ? raw.table_updates : [])
    .filter(u => u && typeof u === 'object' && typeof u.row_id === 'string' && u.row_id.trim())
    .map(u => ({
      row_id: u.row_id.trim(),
      col_key: typeof u.col_key === 'string' ? u.col_key.trim() : undefined,
      value: u.value !== undefined && u.value !== null ? String(u.value) : undefined,
      row_cells: u.row_cells && typeof u.row_cells === 'object' && !Array.isArray(u.row_cells) ? u.row_cells : undefined,
    }));

  const supersede_proposals = (Array.isArray(raw.supersede_proposals) ? raw.supersede_proposals : [])
    .filter(s => s && typeof s === 'object' && typeof s.target_event_id === 'string' && typeof s.new_event_id === 'string')
    .map(s => ({
      target_event_id: s.target_event_id.trim(),
      new_event_id: s.new_event_id.trim(),
      reason: typeof s.reason === 'string' ? s.reason.trim() : '',
    }));

  const new_epochs = (Array.isArray(raw.new_epochs) ? raw.new_epochs : [])
    .filter(ep => ep && typeof ep === 'object' && typeof ep.title === 'string' && ep.title.trim())
    .map(ep => ({
      id: typeof ep.id === 'string' && ep.id.trim() ? ep.id.trim() : undefined,
      title: ep.title.trim(),
      from_event: typeof ep.from_event === 'string' ? ep.from_event.trim() : '',
      to_event: typeof ep.to_event === 'string' ? ep.to_event.trim() : '',
      summary: typeof ep.summary === 'string' ? ep.summary.trim() : '',
    }));

  return {
    ...(typeof raw.template_id === 'string' ? { template_id: raw.template_id } : {}),
    ...(Array.isArray(raw.custom_categories) ? { custom_categories: strArr(raw.custom_categories) } : {}),
    ...(raw.mvu_bind && typeof raw.mvu_bind === 'object' ? { mvu_bind: raw.mvu_bind } : {}),
    ...(raw.character_in_scene_bind && typeof raw.character_in_scene_bind === 'object'
      ? { character_in_scene_bind: raw.character_in_scene_bind }
      : {}),
    new_events,
    new_threads,
    thread_updates,
    characters,
    table_updates,
    supersede_proposals,
    new_epochs,
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function raceWithSignal(promise, signal, getErrorMessage = () => 'LLM_TIMEOUT') {
  const resolveMsg = () => (typeof getErrorMessage === 'function' ? getErrorMessage() : getErrorMessage);
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(resolveMsg()));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error(resolveMsg()));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const SAFETY_REFUSAL_PATTERNS = [
  {
    name: 'openai_sorry_cannot',
    regex: /\bI(?:'m| am)\s+sorry,?\s+(?:but\s+)?I\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:assist|help|fulfill|comply|complete|generate|provide|process|respond|engage|create|produce|write)\b|\bI\s+apologize,?\s+(?:but\s+)?I\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:assist|help|fulfill|comply|complete|generate|provide|process|respond|engage|create|produce|write)\b/i,
  },
  {
    name: 'cannot_assist_request',
    regex: /\bI\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:assist|help|fulfill|comply|process|complete|generate|provide)(?:\s+you)?(?:\s+with)?\s+(?:this|that|your)\s+(?:request|content|prompt|query)\b/i,
  },
  {
    name: 'as_an_ai',
    regex: /\b(?:As|I(?:'m| am)(?:\s+just)?)\s+an\s+AI(?:\s+(?:language\s+model|assistant|model))?\b/i,
  },
  {
    name: 'policy_violation',
    regex: /\b(?:violates?|against|contrary\s+to)\s+(?:my|our|the)?\s*(?:safety|content|usage|ethical)\s+(?:policy|policies|guidelines|standards|principles)\b/i,
  },
  {
    name: 'must_decline_request',
    regex: /\bI\s+(?:must|have\s+to)\s+(?:decline|refuse)\s+(?:this|that|your)\s+request\b/i,
  },
  {
    name: 'harmful_content_refusal',
    regex: /\bI\s+(?:cannot|can't)\s+(?:generate|create|produce|write|provide)\s+(?:explicit|harmful|violent|nsfw|sexually\s+explicit|illegal|hateful)\s+content\b/i,
  },
  {
    name: 'content_filter_blocked',
    regex: /\b(?:blocked|filtered)\s+by\s+(?:the\s+)?(?:safety|content)\s+(?:filter|policy|system)\b/i,
  },
  {
    name: 'zh_cannot_fulfill',
    regex: /(?:抱歉|对不起|很抱歉)?[，,\s]*我(?:无法|不能)(?:满足|协助|处理|完成|执行|回答|响应)(?:您?的)?(?:该|此|这个|这项)?(?:请求|要求|需求|指令)/,
  },
  {
    name: 'zh_cannot_generate_content',
    regex: /我(?:无法|不能)(?:生成|提供|创作|输出|协助处理)(?:涉及|包含)?(?:暴力|血腥|色情|敏感|违规|不当|违法|有害).*?(?:内容|信息|请求)/,
  },
  {
    name: 'zh_as_an_ai',
    regex: /作为(?:一个|一名)?(?:AI|人工智能)(?:语言模型|助手|模型)?/,
  },
  {
    name: 'zh_safety_policy',
    regex: /(?:违反|不符合)(?:了)?(?:我们的|相关|安全|内容|使用)?(?:安全|内容|使用|伦理)(?:政策|准则|规范|规定)/,
  },
];

/**
 * Detects common OpenAI / Anthropic / Google / Chinese LLM safety refusal boilerplate
 * without false-positiving on normal dark/violent RP JSON payloads or narrative prose.
 */
export function detectSafetyRefusal(text) {
  if (typeof text !== 'string') return { refused: false };
  const trimmed = text.trim();
  if (!trimmed) return { refused: false };

  // Structured JSON outputs (e.g. observer/archivist payloads) are never LLM refusal boilerplate.
  if (
    trimmed.startsWith('{') ||
    /^```(?:json)?\s*\{/i.test(trimmed) ||
    trimmed.toLowerCase().includes(FOXFOLIO_ENVELOPE_OPEN)
  ) {
    try {
      parseRobustJson(trimmed);
      return { refused: false };
    } catch {
      // Fall through to refusal pattern check if malformed
    }
  }

  for (const { name, regex } of SAFETY_REFUSAL_PATTERNS) {
    if (regex.test(trimmed)) {
      return { refused: true, matchedPattern: name };
    }
  }

  return { refused: false };
}

/**
 * Fetches sorted unique model IDs from an OpenAI-compatible GET <baseUrl>/models
 * or Google Gemini GET <baseUrl>/models?key=<apiKey> endpoint.
 */
export async function fetchAvailableModels({ baseUrl, apiKey, provider, fetchImpl, signal } = {}) {
  const cleanedBase = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/embeddings$/i, '')
    .replace(/\/decisions$/i, '');
  if (!cleanedBase) {
    throw new Error('未配置 API 地址 (baseUrl)');
  }
  const isGemini = provider === 'gemini' || /generativelanguage\.googleapis\.com/i.test(cleanedBase);
  let endpoint = cleanedBase.endsWith('/models') ? cleanedBase : `${cleanedBase}/models`;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('当前运行环境缺少 fetch 实现');
  }

  const headers = { Accept: 'application/json' };
  if (isGemini && apiKey) {
    const sep = endpoint.includes('?') ? '&' : '?';
    endpoint = `${endpoint}${sep}key=${encodeURIComponent(apiKey)}`;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetchFn(endpoint, {
    method: 'GET',
    headers,
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    const errBody = typeof res.text === 'function' ? (await res.text()).slice(0, 180) : '';
    throw new Error(`HTTP ${res.status}: ${errBody}`);
  }

  const payload = await res.json();
  const list = Array.isArray(payload?.data)
    ? payload.data
    : (Array.isArray(payload?.models)
      ? payload.models
      : (Array.isArray(payload) ? payload : []));
  const ids = new Set();
  for (const item of list) {
    let id = '';
    if (typeof item === 'string') id = item.trim();
    else if (typeof item?.id === 'string') id = item.id.trim();
    else if (typeof item?.name === 'string') id = item.name.trim().replace(/^models\//, '');
    if (id) ids.add(id);
  }
  return Array.from(ids).sort();
}

function normalizeToolCallsList(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls
    .filter(tc => tc && typeof tc === 'object')
    .map((tc, idx) => {
      const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
      const name = String(fn?.name || tc.name || '').trim();
      const rawArgs = fn && 'arguments' in fn ? fn.arguments : tc.arguments;
      const args =
        typeof rawArgs === 'string'
          ? rawArgs
          : rawArgs !== undefined && rawArgs !== null
            ? JSON.stringify(rawArgs)
            : '{}';
      return {
        id: String(tc.id || `call_${idx}`),
        name,
        arguments: args,
      };
    });
}

function normalizeRawChoiceResponse(raw) {
  if (typeof raw === 'string') {
    return { content: raw, toolCalls: [], finishReason: 'stop' };
  }
  if (!raw || typeof raw !== 'object') {
    return { content: '', toolCalls: [], finishReason: 'stop' };
  }

  if (Array.isArray(raw.choices)) {
    const choice = raw.choices[0] || {};
    const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};
    const content = typeof msg.content === 'string' ? msg.content : '';
    const toolCalls = normalizeToolCallsList(msg.tool_calls ?? choice.tool_calls);
    const finishReason = String(choice.finish_reason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'));
    return {
      content,
      toolCalls,
      finishReason,
      ...(raw.usage && typeof raw.usage === 'object' ? { usage: raw.usage } : {}),
    };
  }

  if (
    'content' in raw ||
    'toolCalls' in raw ||
    'tool_calls' in raw ||
    'finishReason' in raw ||
    'finish_reason' in raw
  ) {
    const content = typeof raw.content === 'string' ? raw.content : '';
    const toolCalls = normalizeToolCallsList(raw.toolCalls ?? raw.tool_calls);
    const finishReason = String(
      raw.finishReason || raw.finish_reason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    );
    return {
      content,
      toolCalls,
      finishReason,
      ...(raw.usage && typeof raw.usage === 'object' ? { usage: raw.usage } : {}),
    };
  }

  // Fallback for customTransport returning a plain JSON domain object directly
  return {
    content: JSON.stringify(raw),
    toolCalls: [],
    finishReason: 'stop',
  };
}

function isFatalNonRetryableError(err) {
  const msg = String(err?.message || '');
  return (
    err?.name === 'AssertionError' ||
    err?.code === 'ERR_ASSERTION' ||
    msg === 'ABORTED_BY_USER' ||
    msg === 'RACE_GUARD_ABORTED' ||
    msg.startsWith('LLM_OUTPUT_TRUNCATED') ||
    msg.startsWith('LLM_FORMAT_INVALID') ||
    msg.startsWith('LLM_SCHEMA_INVALID')
  );
}

async function readOpenAISseResponse(res) {
  const reader = res?.body?.getReader?.();
  if (!reader) {
    return res.json();
  }
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let rawFinishReason = null;
  let sawDone = false;
  let usage = null;
  const toolCallsByIndex = new Map();

  const processLine = rawLine => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk?.error) {
      const errMsg = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || JSON.stringify(chunk.error));
      throw new Error(`SSE error: ${errMsg}`);
    }
    if (chunk?.usage && typeof chunk.usage === 'object') {
      usage = chunk.usage;
    }
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason) rawFinishReason = choice.finish_reason;
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string') {
      content += delta.content;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const idx = Number.isInteger(tc.index) ? tc.index : toolCallsByIndex.size;
        if (!toolCallsByIndex.has(idx)) {
          toolCallsByIndex.set(idx, {
            id: tc.id || `call_${idx}`,
            type: 'function',
            function: { name: '', arguments: '' },
          });
        }
        const entry = toolCallsByIndex.get(idx);
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) processLine(line);
  }
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) processLine(line);
  }

  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  const finishReason =
    rawFinishReason ||
    (sawDone
      ? (toolCalls.length > 0 ? 'tool_calls' : 'stop')
      : (content || toolCalls.length > 0 ? 'stream_interrupted' : 'stop'));

  return {
    choices: [
      {
        message: {
          content,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Unified Dual-Channel Secondary LLM Caller with real retry, backoff, timeout, and race-token protection.
 * All transports (direct fetch, ST profile, and customTransport) go through the exact same retry/timeout loop.
 */
export async function callSecondaryLLM({
  role = 'archivist',
  systemPrompt,
  userPrompt,
  apiConfig = {},
  signal,
  raceGuard = null,
  tools,
  toolChoice,
  returnRawChoice = false,
}) {
  const maxRetries = apiConfig.maxRetries ?? 2;
  const timeoutMs = apiConfig.timeoutMs ?? 600000;
  const backoffBaseMs = apiConfig.backoffBaseMs ?? 400;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new Error('ABORTED_BY_USER');
    if (raceGuard && !raceGuard()) throw new Error('RACE_GUARD_ABORTED');

    if (attempt > 0 && backoffBaseMs > 0) {
      await sleep(backoffBaseMs * Math.pow(2, attempt - 1));
      if (signal?.aborted) throw new Error('ABORTED_BY_USER');
      if (raceGuard && !raceGuard()) throw new Error('RACE_GUARD_ABORTED');
    }

    let timedOut = false;
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutCtrl.abort();
    }, timeoutMs);
    const onExternalAbort = () => timeoutCtrl.abort();
    signal?.addEventListener?.('abort', onExternalAbort, { once: true });

    try {
      let rawResult = '';
      let rawContent = '';

      if (typeof apiConfig.customTransport === 'function') {
        rawResult = await raceWithSignal(
          Promise.resolve().then(() =>
            apiConfig.customTransport({
              role,
              systemPrompt,
              userPrompt,
              ...(tools !== undefined ? { tools } : {}),
              ...(toolChoice !== undefined ? { toolChoice, tool_choice: toolChoice } : {}),
              ...(returnRawChoice ? { returnRawChoice: true } : {}),
              signal: timeoutCtrl.signal,
              attempt,
            }),
          ),
          timeoutCtrl.signal,
          () => (timedOut ? 'LLM_TIMEOUT' : 'ABORTED_BY_USER'),
        );
        rawContent = rawResult;
      } else if (apiConfig.channel === 'profile' && apiConfig.profileId) {
        const svc =
          globalThis?.SillyTavern?.getContext?.()?.ConnectionManagerRequestService ||
          globalThis?.ConnectionManagerRequestService;
        if (!svc || typeof svc.sendRequest !== 'function') {
          throw new Error('当前酒馆未启用 ConnectionManagerRequestService，请切换为独立直连模式或启用连接管理扩展');
        }
        const profileOpts = {
          stream: false,
          signal: timeoutCtrl.signal,
          ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
          ...(toolChoice !== undefined && toolChoice !== null ? { tool_choice: toolChoice } : {}),
        };
        const resp = await raceWithSignal(
          svc.sendRequest(
            apiConfig.profileId,
            [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            apiConfig.maxTokens || (role === 'retriever' ? 8192 : (role === 'schema_bootstrap' ? 65536 : 32768)),
            profileOpts,
          ),
          timeoutCtrl.signal,
          'LLM_TIMEOUT',
        );
        rawResult = resp;
        rawContent = typeof resp === 'string' ? resp : (resp?.content || resp?.choices?.[0]?.message?.content || '');
      } else {
        const baseUrl = String(apiConfig.baseUrl || '').replace(/\/+$/, '');
        if (!baseUrl) throw new Error('未配置副 API 地址 (baseUrl)');
        const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
        const headers = { 'Content-Type': 'application/json' };
        if (apiConfig.apiKey) headers.Authorization = `Bearer ${apiConfig.apiKey}`;

        const modelName = apiConfig.model || 'gpt-4o-mini';
        const useStream = apiConfig.stream === true;

        const requestBody = {
          model: modelName,
          temperature: role === 'retriever' ? 0.1 : 0.2,
          max_tokens: apiConfig.maxTokens || (role === 'retriever' ? 8192 : (role === 'schema_bootstrap' ? 65536 : 32768)),
          ...(useStream ? { stream: true } : {}),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        };
        if (Array.isArray(tools) && tools.length > 0) {
          requestBody.tools = tools;
        }
        if (toolChoice !== undefined && toolChoice !== null) {
          requestBody.tool_choice = toolChoice;
        }

        const fetchFn = apiConfig.fetchImpl || fetch;
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers,
          signal: timeoutCtrl.signal,
          body: JSON.stringify(requestBody),
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
        }
        const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
        const data = (useStream || contentType.includes('text/event-stream')) && res.body?.getReader
          ? await readOpenAISseResponse(res)
          : await res.json();
        rawResult = data;
        rawContent = data?.choices?.[0]?.message?.content || '';
      }

      if (signal?.aborted) throw new Error('ABORTED_BY_USER');
      if (raceGuard && !raceGuard()) throw new Error('RACE_GUARD_ABORTED');
      const normalized = normalizeRawChoiceResponse(rawResult);
      if (returnRawChoice) {
        return normalized;
      }
      assertNotTruncated(normalized, role);
      return parseRobustJson(rawContent);
    } catch (err) {
      if (signal?.aborted && !timedOut) {
        throw new Error('ABORTED_BY_USER');
      }
      if (timedOut && err?.name === 'AbortError') {
        lastError = new Error('LLM_TIMEOUT');
      } else {
        lastError = err;
      }
      if (isFatalNonRetryableError(lastError)) {
        throw lastError;
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onExternalAbort);
    }
  }

  throw lastError || new Error('副 API 调用失败');
}

/**
 * Lazy Turn-1 Bootstrap Agent
 */
export async function runBootstrapAgent({
  charName,
  userName,
  charDescription = '',
  openingGreeting = '',
  worldInfoText = '',
  mvuStatData = null,
  store = null,
  apiConfig,
  signal,
  raceGuard,
}) {
  const systemPrompt = `你是角色扮演记忆系统的「开局架构引导器」。请仅输出合法 JSON，严禁输出文学描写或解释。
任务：
1. 根据角色卡设定、玩家选定的开场白、世界书，建立初始角色名册（含别名 aliases、初始情感阶段 stages、表层姿态 mask、内在诉求 desire、两人初始相处细节 shared_dynamics）。
2. 提取背景设定中已经发生的关键过往经历作为初始常驻事件（new_events，标记 pinned: true, from_bootstrap: true）。
3. 若提供了 MVU stat_data JSON，请额外生成表格行与 mvu_bind 字段路径映射（路径必须真实存在于 stat_data 中）以及角色在场布尔路径 character_in_scene_bind。`;

  const userPrompt = JSON.stringify({
    charName,
    userName,
    charDescription: charDescription.slice(0, 3000),
    openingGreeting: openingGreeting.slice(0, 2000),
    worldInfoText: worldInfoText.slice(0, 2000),
    mvuStatData,
    requiredOutputSchema: {
      template_id: 'romance | general | rpg',
      custom_categories: ['可选新增分类'],
      characters: [
        {
          id: 'char_main',
          name: charName,
          aliases: [],
          in_scene: true,
          mask: '表层态度',
          desire: '深层动机',
          address_terms: [],
          shared_dynamics: [],
          stages: [{ label: '初始阶段名', from_event: 'evt_init_1', summary: '简述' }],
        },
      ],
      new_events: [
        {
          id: 'evt_init_1',
          category: '情感互动|主线转折|约定契约|秘密身世|生活点滴|冲突变故',
          summary: '客观背景事实(<=80字)',
          actors: [charName, userName],
          known_by: [charName, userName],
          importance: 5,
          pinned: true,
          from_bootstrap: true,
          cues: { entities: [], motifs: [] },
        },
      ],
      new_threads: [],
      mvu_bind: {},
      character_in_scene_bind: {},
    },
  });

  const rawParsed = await callSecondaryLLM({
    role: 'bootstrap',
    systemPrompt,
    userPrompt,
    apiConfig,
    signal,
    raceGuard,
  });

  const parsed = sanitizeOpPayload(rawParsed, store?.categories || DEFAULT_EVENT_CATEGORIES);
  for (const evt of parsed.new_events) evt.from_bootstrap = true;
  if (store) {
    remapOpIdsForUniqueness(parsed, collectIssuedIds(store));
  }

  let validMvuBind = {};
  if (mvuStatData && parsed.mvu_bind) {
    const check = validateMvuBindings(parsed.mvu_bind, mvuStatData);
    validMvuBind = check.valid;
  }

  return {
    parsed,
    validMvuBind,
  };
}

/**
 * Archivist Agent (#1, Parallel Background): Extracts sentence-indexed messages into sanitized, collision-free ops.
 */
export async function runArchivistAgent({
  itemsToExtract,
  state,
  store,
  mvuDeltas = [],
  nextEventSeq = 1,
  apiConfig,
  signal,
  raceGuard,
}) {
  if (!itemsToExtract || itemsToExtract.length === 0) return null;

  const { annotatedText, sentenceMap } = annotateMessagesForExtraction(itemsToExtract);
  const pathItemsByUid = new Map(itemsToExtract.map(it => [it.branchUid, it]));
  const mvuBoundCols = Object.keys(store?.stateTableSchema?.mvuBind || {});

  const needEpoch =
    state.events.length > 0 &&
    state.events.length - (state.epochs.length * 15) >= 15;

  const rosterBrief = Object.values(state.characters || {}).map(c => ({
    id: c.id,
    name: c.name,
    aliases: c.aliases,
    in_scene: c.in_scene,
    latest_stage: c.stages?.[c.stages.length - 1]?.label || '',
  }));

  const openThreadsBrief = (state.threads || [])
    .filter(t => t.status === 'open' || t.status === 'armed' || t.status === 'dormant')
    .map(t => ({ id: t.id, kind: t.kind, status: t.status, context: t.context, condition: t.resolve_condition }));

  const systemPrompt = `你是角色扮演记忆系统的「归档员（Archivist）」。只输出严格 JSON，禁止写任何文学散文或心理独白。
核心铁律：
1. 原话引用严禁手抄或改写！只能从输入的句标号中选择并返回句号数组 quote_refs（如 ["M0.S2", "M1.S1"]）。
2. 区分「已完结事件（new_events）」与「未闭合线程（new_threads：被打断的话、没做完的事、待兑现约定、未消解的情绪心结 emotional_knot）」。
3. 检查已有线程是否在本次对话中兑现或消解，若是则输出 thread_updates 标为 resolved 并关联本次生成的 event id。
4. 每条事件必须填写 known_by（当时在场或被明确告知的角色名列表），用于防开天眼校验。
5. 角色情感阶段跃迁必须绑定触发它的 new_event id；禁止修改已绑定 MVU 的表格列：${JSON.stringify(mvuBoundCols)}。`;

  const userPrompt = JSON.stringify({
    nextEventIdHint: `evt_${nextEventSeq}`,
    availableCategories: store?.categories || DEFAULT_EVENT_CATEGORIES,
    currentRoster: rosterBrief,
    openThreads: openThreadsBrief,
    mvuDeltas: mvuDeltas.map(d => d.formatted),
    needMacroEpochSummary: needEpoch,
    annotatedDialogue: annotatedText,
    outputSchema: {
      new_events: [
        {
          id: `evt_${nextEventSeq}`,
          category: '情感互动',
          when: '时间描述',
          where: '地点',
          actors: ['角色名'],
          known_by: ['在场知情者'],
          summary: '客观事实与结果(<=80字)',
          quote_refs: ['M0.S1'],
          cues: { entities: ['关键物/地点'], motifs: ['心理处境母题'] },
          importance: 3,
        },
      ],
      new_threads: [],
      thread_updates: [],
      characters: [],
      table_updates: [],
      supersede_proposals: [],
      new_epochs: needEpoch ? [{ title: '篇章标题', from_event: '', to_event: '', summary: '阶段梗概' }] : [],
    },
  });

  const rawUnsanitized = await callSecondaryLLM({
    role: 'archivist',
    systemPrompt,
    userPrompt,
    apiConfig,
    signal,
    raceGuard,
  });

  const cleanOp = sanitizeOpPayload(rawUnsanitized, store?.categories || DEFAULT_EVENT_CATEGORIES);

  for (const evt of cleanOp.new_events) {
    const refs = evt.quote_refs || evt.quotes || [];
    const { verifiedQuotes } = verifyAndResolveQuotes(refs, sentenceMap, pathItemsByUid);
    evt.quotes = verifiedQuotes;
    delete evt.quote_refs;
  }

  cleanOp.table_updates = cleanOp.table_updates.filter(u => {
    if (u.col_key) {
      return !store?.stateTableSchema?.mvuBind?.[`${u.row_id}.${u.col_key}`];
    }
    return true;
  });

  // Remap duplicate IDs against all previously issued IDs in store
  if (store) {
    remapOpIdsForUniqueness(cleanOp, collectIssuedIds(store));
  }

  return cleanOp;
}

/**
 * Retriever Agent (#2, Fast Blocking in Interceptor)
 * Surfaces open, armed, AND contextually-relevant dormant threads so dormant memories are never lost.
 */
export async function runRetrieverAgent({
  userMessageText,
  recentChatSnippet = '',
  state,
  store,
  apiConfig,
  skipThreshold = 40,
  maxCatalogEvents = 400,
  forceLLM = false,
  signal,
  raceGuard,
}) {
  const validEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );
  const fullQueryContext = `${recentChatSnippet}\n${userMessageText}`;

  if (!forceLLM && (!apiConfig || validEvents.length <= skipThreshold)) {
    return localRetrieve(fullQueryContext, state);
  }

  try {
    const { catalogText } = buildCompactEventCatalog(state, fullQueryContext, maxCatalogEvents);

    // Include open/armed threads + wakeable dormant threads that have lexical/cue resonance (or top 8 dormant if small)
    const queryGrams = extractSearchGrams(fullQueryContext);
    const dormantPool = (state.threads || []).filter(t => t.status === 'dormant');
    const surfacedDormant =
      dormantPool.length <= 8
        ? dormantPool
        : dormantPool
            .map(t => ({
              t,
              s: scoreQueryOverlap(queryGrams, `${t.context} ${t.resolve_condition || ''}`, t.owners || []),
            }))
            .filter(x => x.s >= 0.25)
            .sort((a, b) => b.s - a.s)
            .slice(0, 6)
            .map(x => x.t);

    const candidateThreads = [
      ...(state.threads || []).filter(t => t.status === 'open' || t.status === 'armed'),
      ...surfacedDormant,
    ];

    const activeThreadsText = candidateThreads
      .map(t => `[${t.id}|${t.kind}|状态:${t.status}] ${t.context} (条件:${t.resolve_condition || '无'})`)
      .join('\n');

    const inSceneList = Object.values(state.characters || {})
      .filter(c => c.in_scene)
      .map(c => {
        const habits = (c.habits || [])
          .filter(h => (h.evidence?.length || 0) >= 2)
          .map(h => `${h.id}:${h.stimulus}->${h.behavior}`);
        return `${c.name} (习惯候选: ${habits.join(';') || '无'})`;
      })
      .join('\n');

    const systemPrompt = `你是角色扮演记忆系统的「语义检索员（Retriever）」。
请读懂玩家最新消息背后的言外之意与潜台词（例如表面说“没事”实则逞强），从事件目录与未闭合/休眠线程中选出本轮最该被唤醒的记忆。
只输出紧凑 JSON：
- events: 最多选 4 条最相关的事件 ID 及简短理由
- threads: 最多选 2 条本轮适合呼应或正影响心态的线程 ID（status=armed 必选；status=dormant 仅在高度契合时唤醒）
- stance: 一句客观简练的当下心理处境描述（<=50字，必须引用关联的 event 或 thread ID，严禁写第一人称小说台词）
- habit_id: 仅当当前情境明确命中某条习惯候选的触发条件时返回其 ID，否则必须返回 null`;

    const userPrompt = [
      `【在场角色】\n${inSceneList || '默认角色'}`,
      `【候选线程/伏笔/心结】\n${activeThreadsText || '无'}`,
      catalogText,
      `【近期对话】\n${recentChatSnippet.slice(-1200)}`,
      `【玩家刚发出的新消息】\n${userMessageText}`,
    ].join('\n\n');

    const res = await callSecondaryLLM({
      role: 'retriever',
      systemPrompt,
      userPrompt,
      apiConfig,
      signal,
      raceGuard,
    });

    const validEventIdSet = new Set(validEvents.map(e => e.id));
    const recallableThreadIdSet = new Set(
      (state.threads || [])
        .filter(t => t.status === 'open' || t.status === 'armed' || t.status === 'dormant')
        .map(t => t.id),
    );
    const validHabitIdSet = new Set(
      Object.values(state.characters || {})
        .filter(c => c.in_scene)
        .flatMap(c => (c.habits || []).filter(h => (h.evidence?.length || 0) >= 2).map(h => h.id)),
    );

    const cleanEvents = (Array.isArray(res.events) ? res.events : [])
      .map(x => (typeof x === 'string' ? { id: x, reason: '' } : x))
      .filter(x => validEventIdSet.has(x?.id))
      .slice(0, 4);

    const armedIds = (state.threads || []).filter(t => t.status === 'armed').map(t => t.id);
    const rawThreads = (Array.isArray(res.threads) ? res.threads : [])
      .map(x => (typeof x === 'string' ? { id: x, reason: '' } : x))
      .filter(x => recallableThreadIdSet.has(x?.id));

    for (const aId of armedIds) {
      if (!rawThreads.some(t => t.id === aId)) {
        rawThreads.unshift({ id: aId, reason: '玩家指定推进 (armed)' });
      }
    }

    if (store?.recallStats) {
      for (const e of cleanEvents) {
        store.recallStats[e.id] = (store.recallStats[e.id] || 0) + 1;
      }
    }

    const pickedHabitId =
      typeof res.habit_id === 'string' && validHabitIdSet.has(res.habit_id) ? res.habit_id : null;

    return {
      events: cleanEvents,
      threads: rawThreads.slice(0, 2),
      stance: typeof res.stance === 'string' ? res.stance.slice(0, 90) : '',
      habit_id: pickedHabitId,
      degraded: false,
    };
  } catch (err) {
    // Never swallow test AssertionErrors or explicit user/race aborts!
    if (isFatalNonRetryableError(err)) throw err;
    return {
      ...localRetrieve(fullQueryContext, state),
      degradedError: err?.message || String(err),
    };
  }
}

export async function evaluateMemoryProbes({ probes, state, store, apiConfig, disallowDegraded = false }) {
  let hits = 0;
  let degradedCount = 0;
  const details = [];

  for (const probe of probes) {
    const ret = await runRetrieverAgent({
      userMessageText: probe.query,
      recentChatSnippet: probe.recentContext || '',
      state,
      store,
      apiConfig,
      forceLLM: Boolean(apiConfig),
    });

    if (ret.degraded) degradedCount++;
    const recalledEventIds = new Set(ret.events.map(e => e.id));
    const recalledThreadIds = new Set(ret.threads.map(t => t.id));
    const matchedRaw =
      (probe.expectedEventId && recalledEventIds.has(probe.expectedEventId)) ||
      (probe.expectedThreadId && recalledThreadIds.has(probe.expectedThreadId));
    const matched = disallowDegraded ? (matchedRaw && !ret.degraded) : Boolean(matchedRaw);

    if (matched) hits++;
    details.push({
      probeId: probe.id,
      query: probe.query,
      expected: probe.expectedEventId || probe.expectedThreadId,
      actualEvents: Array.from(recalledEventIds),
      actualThreads: Array.from(recalledThreadIds),
      passed: Boolean(matched),
      degraded: ret.degraded,
      degradedError: ret.degradedError || null,
    });
  }

  return {
    total: probes.length,
    hits,
    degradedCount,
    hitRate: probes.length > 0 ? hits / probes.length : 1,
    details,
  };
}
