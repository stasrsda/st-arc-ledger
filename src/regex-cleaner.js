/**
 * ST Native Regex Cleaner with safe fallback stripping (ArcLedger v2).
 * Prioritizes SillyTavern's native regex engine (`getRegexedString`) when injected
 * or lazily loaded, and falls back to safe closed-tag stripping so unclosed tags
 * or malformed HTML never wipe subsequent dialogue.
 */

const BUILTIN_STRIP_RULES = [
  { name: 'think', regex: /<think(?:\s[^>]*)?>[\s\S]*?<\/think>/gi },
  { name: 'thinking', regex: /<thinking(?:\s[^>]*)?>[\s\S]*?<\/thinking>/gi },
  { name: 'UpdateVariable', regex: /<UpdateVariable(?:\s[^>]*)?>[\s\S]*?<\/UpdateVariable>/gi },
];

let cachedNativeRegex = null;
let attemptedNativeLoad = false;

/**
 * Safely lazily loads SillyTavern's native regex engine in browser runtime.
 * Returns null in Node.js / standalone environments or if the extension is absent.
 * @returns {Promise<{ getRegexedString: Function, regex_placement: object } | null>}
 */
export async function loadNativeRegexEngine() {
  if (attemptedNativeLoad) return cachedNativeRegex;
  attemptedNativeLoad = true;
  try {
    const mod = await import('../../../../extensions/regex/engine.js');
    if (mod && typeof mod.getRegexedString === 'function' && mod.regex_placement) {
      cachedNativeRegex = {
        getRegexedString: mod.getRegexedString,
        regex_placement: mod.regex_placement,
      };
      return cachedNativeRegex;
    }
  } catch {
    // Expected outside SillyTavern browser host
  }
  cachedNativeRegex = null;
  return null;
}

/**
 * Compiles a user-supplied regex string (`pattern` or `/pattern/flags`) safely.
 * Returns null on empty or invalid patterns without throwing.
 * @param {string} rawPattern
 * @returns {{ label: string, regex: RegExp } | null}
 */
function compileCustomPattern(rawPattern) {
  if (typeof rawPattern !== 'string') return null;
  const trimmed = rawPattern.trim();
  if (!trimmed) return null;

  let body = trimmed;
  let flags = 'g';

  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const rawFlags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuydv]*$/.test(rawFlags)) {
        body = trimmed.slice(1, lastSlash);
        const uniqueFlags = new Set(rawFlags.split(''));
        uniqueFlags.add('g');
        flags = Array.from(uniqueFlags).join('');
      }
    }
  }

  if (!body) return null;

  try {
    const regex = new RegExp(body, flags);
    const tagMatch = body.match(/^<\/?([A-Za-z][A-Za-z0-9_-]*)/);
    const label = tagMatch ? tagMatch[1] : 'custom';
    return { label, regex };
  } catch {
    return null;
  }
}

/**
 * Applies a regex replacement and reports whether at least one match was stripped.
 * @param {string} input
 * @param {RegExp} regex
 * @returns {{ text: string, matched: boolean }}
 */
function stripWithPattern(input, regex) {
  let matched = false;
  const text = input.replace(regex, () => {
    matched = true;
    return '';
  });
  return { text, matched };
}

/**
 * Cleans a single chat floor's raw text using ST native regex (if provided) and
 * safe closed-tag fallback stripping.
 * @param {string} rawText
 * @param {object} [options]
 * @param {boolean} [options.isUser]
 * @param {number} [options.depth]
 * @param {{ getRegexedString: Function, regex_placement: object }} [options.nativeRegex]
 * @param {boolean} [options.enableFallbackStrip=true]
 * @param {string[]} [options.customStripPatterns]
 * @returns {{ text: string, usedNativeRegex: boolean, strippedTags: string[] }}
 */
export function cleanFloorText(rawText, options = {}) {
  let text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  let usedNativeRegex = false;
  const strippedSet = new Set();

  const native = options?.nativeRegex;
  if (native && typeof native.getRegexedString === 'function' && native.regex_placement) {
    const placement = options.isUser
      ? native.regex_placement.USER_INPUT
      : native.regex_placement.AI_OUTPUT;
    if (placement !== undefined) {
      try {
        const depth = Number.isFinite(options.depth) ? options.depth : 0;
        const nativeResult = native.getRegexedString(text, placement, { isPrompt: true, depth });
        if (typeof nativeResult === 'string') {
          text = nativeResult;
          usedNativeRegex = true;
        }
      } catch {
        // Native regex failure falls back cleanly without throwing
      }
    }
  }

  if (options?.enableFallbackStrip !== false) {
    for (const rule of BUILTIN_STRIP_RULES) {
      const res = stripWithPattern(text, rule.regex);
      text = res.text;
      if (res.matched) strippedSet.add(rule.name);
    }

    const customPatterns = Array.isArray(options?.customStripPatterns)
      ? options.customStripPatterns
      : (Array.isArray(options?.customPatterns) ? options.customPatterns : null);
    if (customPatterns) {
      for (const patternStr of customPatterns) {
        const compiled = compileCustomPattern(patternStr);
        if (!compiled) continue;
        const res = stripWithPattern(text, compiled.regex);
        text = res.text;
        if (res.matched) strippedSet.add(compiled.label);
      }
    }

    text = text.replace(/\n{3,}/g, '\n\n').trim();
  }

  return {
    text,
    usedNativeRegex,
    strippedTags: Array.from(strippedSet),
  };
}

/**
 * Cleans a clamped inclusive floor range `[startFloor, endFloor]` from an ST chat array,
 * skipping `is_system === true` messages.
 * @param {Array<object>} chat
 * @param {number} [startFloor=0]
 * @param {number} [endFloor]
 * @param {object} [options]
 * @returns {Array<{ floor: number, name: string, isUser: boolean, text: string, rawLength: number }>}
 */
export function cleanChatRange(chat, startFloor, endFloor, options = {}) {
  if (!Array.isArray(chat) || chat.length === 0) return [];

  const maxFloor = chat.length - 1;
  const rawStart = startFloor == null || !Number.isFinite(Number(startFloor))
    ? 0
    : Math.trunc(Number(startFloor));
  const rawEnd = endFloor == null || !Number.isFinite(Number(endFloor))
    ? maxFloor
    : Math.trunc(Number(endFloor));

  const clampedStart = Math.max(0, Math.min(maxFloor, rawStart));
  const clampedEnd = Math.max(0, Math.min(maxFloor, rawEnd));

  if (clampedStart > clampedEnd) return [];

  const results = [];
  for (let floor = clampedStart; floor <= clampedEnd; floor++) {
    const msg = chat[floor];
    if (!msg || msg.is_system === true) continue;

    const isUser = Boolean(msg.is_user);
    const name = msg.name || (isUser ? 'User' : 'Char');
    const activeSwipe = Array.isArray(msg.swipes) ? msg.swipes[msg.swipe_id ?? 0] : undefined;
    const rawText = String(msg.mes ?? activeSwipe ?? msg.text ?? '');
    const depth = Number.isFinite(options?.depth) ? options.depth : (maxFloor - floor);

    const cleaned = cleanFloorText(rawText, {
      ...options,
      isUser,
      depth,
    });

    results.push({
      floor,
      name,
      isUser,
      text: cleaned.text,
      rawLength: rawText.length,
    });
  }

  return results;
}
