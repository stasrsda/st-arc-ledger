/**
 * Message Branch Keying, Edit Gating, Fingerprints and Verbatim Sentence Slicing (v0.5.3)
 *
 * Fixes vs v0.5.2:
 * - Swipe-shift safe branch keys: after a swipe is deleted/reordered, uids are re-matched by content hash.
 * - Constant-size edit fingerprints (short text kept verbatim, long text stored as MinHash) instead of
 *   duplicating the whole message text inside every op.
 * - Quote-anchored invalidation: an edit that alters any sentence cited as a verbatim quote invalidates the op,
 *   even when the overall change ratio is below the threshold (e.g. "答应" -> "拒绝").
 * - Lossless sentence splitter (keeps closing quotes, leading punctuation, no lookbehind).
 */

export function fnv1aHash(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

let uidCounter = 0;
export function generateShortUid(prefix = 'b') {
  uidCounter = (uidCounter + 1) % 1679616;
  const rand = Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
  const ts = (Date.now() % 2176782336).toString(36);
  return `${prefix}_${ts}_${uidCounter.toString(36)}${rand}`;
}

export function normalizeTextForCompare(text) {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toCharBigrams(str) {
  const clean = normalizeTextForCompare(str).replace(/\s+/g, '');
  if (!clean) return [];
  if (clean.length === 1) return [clean];
  const out = [];
  for (let i = 0; i < clean.length - 1; i++) {
    out.push(clean.slice(i, i + 2));
  }
  return out;
}

/**
 * Normalized change ratio in [0, 1] (multiset Sørensen–Dice distance over character bigrams).
 */
export function computeChangeRatio(oldText, newText) {
  const aNorm = normalizeTextForCompare(oldText);
  const bNorm = normalizeTextForCompare(newText);
  if (aNorm === bNorm) return 0;
  if (!aNorm || !bNorm) return 1;

  const aGrams = toCharBigrams(aNorm);
  const bGrams = toCharBigrams(bNorm);
  const counts = new Map();
  for (const g of aGrams) counts.set(g, (counts.get(g) || 0) + 1);

  let intersection = 0;
  for (const g of bGrams) {
    const c = counts.get(g) || 0;
    if (c > 0) {
      intersection++;
      counts.set(g, c - 1);
    }
  }
  const diceSimilarity = (2 * intersection) / (aGrams.length + bGrams.length);
  return Math.max(0, Math.min(1, 1 - diceSimilarity));
}

/* ---------------- Constant-size edit fingerprints ---------------- */

export const FP_TEXT_LIMIT = 200;
export const MINHASH_K = 48;
const MINHASH_SEEDS = Array.from({ length: MINHASH_K }, (_, i) => (Math.imul(i + 1, 0x9e3779b1) >>> 0));

function seededHash32(str, seed) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // murmur3 fmix32 avalanche
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function computeMinHashSignature(cleanText) {
  const grams = new Set(toCharBigrams(cleanText));
  const sig = new Array(MINHASH_K).fill(0xffffffff);
  for (const g of grams) {
    for (let i = 0; i < MINHASH_K; i++) {
      const v = seededHash32(g, MINHASH_SEEDS[i]);
      if (v < sig[i]) sig[i] = v;
    }
  }
  return sig;
}

function encodeSig(sig) {
  return sig.map(v => v.toString(36)).join(',');
}

function decodeSig(str) {
  return String(str || '').split(',').map(s => parseInt(s, 36));
}

/**
 * Estimated change ratio (1 - Dice) from two MinHash signatures.
 */
export function estimateChangeFromSignatures(sigA, sigB) {
  if (!sigA?.length || sigA.length !== sigB?.length) return 1;
  let eq = 0;
  for (let i = 0; i < sigA.length; i++) if (sigA[i] === sigB[i]) eq++;
  const jaccard = eq / sigA.length;
  const dice = (2 * jaccard) / (1 + jaccard);
  return Math.max(0, Math.min(1, 1 - dice));
}

/**
 * Builds a compact fingerprint of a message baseline. Short texts are stored verbatim (exact ratio),
 * long texts as a MinHash signature (~0.9KB regardless of message length).
 */
export function computeFingerprint(cleanText) {
  const t = normalizeTextForCompare(cleanText);
  const fp = { h: fnv1aHash(t), n: t.length };
  if (t.length <= FP_TEXT_LIMIT) fp.t = t;
  else fp.mh = encodeSig(computeMinHashSignature(t));
  return fp;
}

export function changeRatioAgainstFingerprint(fp, currentCleanText) {
  const cur = normalizeTextForCompare(currentCleanText);
  if (!fp) return 1;
  if (fp.h === fnv1aHash(cur)) return 0;
  if (typeof fp.t === 'string') return computeChangeRatio(fp.t, cur);
  if (fp.mh) return estimateChangeFromSignatures(decodeSig(fp.mh), computeMinHashSignature(cur));
  return 1;
}

/* ---------------- Branch keys ---------------- */

function swipeTextAt(message, idx) {
  if (Array.isArray(message.swipes) && message.swipes[idx] !== undefined) return message.swipes[idx];
  return idx === (message.swipe_id ?? 0) ? (message.mes ?? '') : undefined;
}

function speakerOf(message) {
  return message.name || (message.is_user ? 'User' : 'Char');
}

function contentHashOf(message, text) {
  return fnv1aHash(`${speakerOf(message)}::${normalizeTextForCompare(text)}`);
}

/**
 * Ensures a persistent, collision-free branchUid for (message, swipeId).
 * Stores uid + content hash per swipe index. If the stored hash at this index no longer matches
 * (a swipe was deleted/reordered), the uid is re-matched by content hash from another index.
 */
export function ensureBranchKey(message, swipeIdOverride = undefined) {
  if (!message || typeof message !== 'object') {
    throw new Error('Invalid message object passed to ensureBranchKey');
  }
  const swipeId = swipeIdOverride !== undefined ? swipeIdOverride : (message.swipe_id ?? 0);
  const rawText = swipeTextAt(message, swipeId) ?? message.mes ?? '';

  if (!message.extra || typeof message.extra !== 'object') message.extra = {};
  if (!message.extra.arc_branch_uids || typeof message.extra.arc_branch_uids !== 'object') {
    message.extra.arc_branch_uids = {};
  }
  if (!message.extra.arc_branch_hashes || typeof message.extra.arc_branch_hashes !== 'object') {
    message.extra.arc_branch_hashes = {};
  }
  const uids = message.extra.arc_branch_uids;
  const hashes = message.extra.arc_branch_hashes;

  const speaker = speakerOf(message);
  const cleanText = normalizeTextForCompare(rawText);
  const contentHash = fnv1aHash(`${speaker}::${cleanText}`);

  let branchUid = uids[swipeId];
  const storedHash = hashes[swipeId];

  if (!branchUid || (storedHash && storedHash !== contentHash)) {
    // Look for an entry elsewhere whose recorded hash equals the current text and whose own index
    // no longer holds that text (i.e. the swipe moved here).
    const movedKey = Object.keys(uids).find(k => {
      if (k === String(swipeId) || !uids[k] || hashes[k] !== contentHash) return false;
      const textAtK = swipeTextAt(message, Number(k));
      return textAtK === undefined || contentHashOf(message, textAtK) !== hashes[k];
    });
    if (movedKey !== undefined) {
      branchUid = uids[movedKey];
      delete uids[movedKey];
      delete hashes[movedKey];
    }
  }

  if (!branchUid) branchUid = generateShortUid('br');
  uids[swipeId] = branchUid;
  hashes[swipeId] = contentHash;

  return {
    branchUid,
    swipeId,
    speaker,
    isUser: Boolean(message.is_user),
    rawText,
    cleanText,
    contentHash,
  };
}

/**
 * Collects verbatim quote texts that the op cites from this branch.
 */
function citedQuotesForBranch(op, branchUid) {
  const out = [];
  if (Array.isArray(op?.citedQuotes)) out.push(...op.citedQuotes);
  for (const evt of op?.new_events || []) {
    for (const q of evt?.quotes || []) {
      if (q?.verified && (!branchUid || q.branchUid === branchUid) && q.text) out.push(q.text);
    }
  }
  return out;
}

/**
 * Returns true when the op for this branch must be discarded and re-extracted:
 * - overall change ratio > threshold, OR
 * - any cited verbatim quote sentence no longer exists in the current text.
 */
export function isOpInvalidatedByEdit(op, currentCleanText, threshold = 0.15, branchUid = null) {
  if (!op) return true;
  const cur = normalizeTextForCompare(currentCleanText);

  let ratio;
  if (op.baseFp) ratio = changeRatioAgainstFingerprint(op.baseFp, cur);
  else if (op.baseCleanText !== undefined) ratio = op.baseCleanText === cur ? 0 : computeChangeRatio(op.baseCleanText, cur);
  else ratio = 0;

  if (ratio > threshold) return true;
  if (ratio === 0) return false;

  const quotes = citedQuotesForBranch(op, branchUid);
  return quotes.some(q => !cur.includes(normalizeTextForCompare(q)));
}

/* ---------------- Sentence slicing & quote verification ---------------- */

/**
 * Lossless sentence splitter: every character (except surrounding whitespace) ends up in exactly one unit.
 * Terminators: 。！？!?；; and newline; trailing closing quotes/brackets stay attached.
 */
export function splitIntoSentences(cleanText) {
  if (!cleanText) return [];
  const matches = String(cleanText).match(
    /[^。！？!?；;\n]*[。！？!?；;\n]+["”'’」』）)】]*|[^。！？!?；;\n]+$/g,
  );
  if (!matches) return [String(cleanText)];
  const parts = matches.map(s => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : [String(cleanText)];
}

export function annotateMessagesForExtraction(pathItems) {
  const sentenceMap = new Map();
  const blocks = [];

  pathItems.forEach((item, mIdx) => {
    const mTag = `M${mIdx}`;
    const sentences = splitIntoSentences(item.cleanText);
    const taggedLines = sentences.map((sent, sIdx) => {
      const refId = `${mTag}.S${sIdx + 1}`;
      sentenceMap.set(refId, {
        refId,
        branchUid: item.branchUid,
        floor: item.floor,
        speaker: item.speaker,
        text: sent,
      });
      return `[${refId}] ${sent}`;
    });
    blocks.push(`=== #${item.floor}楼 ${item.speaker} (uid:${item.branchUid}) ===\n${taggedLines.join(' ')}`);
  });

  return { annotatedText: blocks.join('\n\n'), sentenceMap };
}

export function verifyAndResolveQuotes(rawQuotesOrRefs, sentenceMap, pathItemsByUid) {
  if (!Array.isArray(rawQuotesOrRefs)) return { verifiedQuotes: [], rejectedCount: 0 };

  const verifiedQuotes = [];
  let rejectedCount = 0;

  for (const entry of rawQuotesOrRefs) {
    const refKey = typeof entry === 'string' ? entry.trim() : entry?.ref?.trim?.();
    if (refKey && sentenceMap && sentenceMap.has(refKey)) {
      const hit = sentenceMap.get(refKey);
      verifiedQuotes.push({ branchUid: hit.branchUid, speaker: hit.speaker, text: hit.text, verified: true, via: 'sentence_ref' });
      continue;
    }

    if (refKey && sentenceMap) {
      const rangeMatch = refKey.match(/^(M\d+)\.S(\d+)-(?:M\d+\.)?S(\d+)$/);
      if (rangeMatch) {
        const [, mPrefix, startS, endS] = rangeMatch;
        const collected = [];
        let bUid = null;
        let spk = null;
        for (let i = Number(startS); i <= Number(endS); i++) {
          const subHit = sentenceMap.get(`${mPrefix}.S${i}`);
          if (subHit) {
            bUid = subHit.branchUid;
            spk = subHit.speaker;
            collected.push(subHit.text);
          }
        }
        if (collected.length > 0) {
          verifiedQuotes.push({ branchUid: bUid, speaker: spk, text: collected.join(''), verified: true, via: 'sentence_range_ref' });
          continue;
        }
      }
    }

    if (entry && typeof entry === 'object' && typeof entry.text === 'string') {
      const candidate = normalizeTextForCompare(entry.text);
      if (candidate.length >= 2) {
        const targetItems = entry.branchUid && pathItemsByUid?.has(entry.branchUid)
          ? [pathItemsByUid.get(entry.branchUid)]
          : (pathItemsByUid ? Array.from(pathItemsByUid.values()) : []);

        let matchedItem = null;
        let exactSlice = candidate;
        for (const item of targetItems) {
          if (item.cleanText.includes(candidate)) {
            matchedItem = item;
            exactSlice = candidate;
            break;
          }
          for (const sent of splitIntoSentences(item.cleanText)) {
            if (1 - computeChangeRatio(candidate, sent) >= 0.9) {
              matchedItem = item;
              exactSlice = sent;
              break;
            }
          }
          if (matchedItem) break;
        }

        if (matchedItem) {
          verifiedQuotes.push({ branchUid: matchedItem.branchUid, speaker: matchedItem.speaker, text: exactSlice, verified: true, via: 'substring_verified' });
          continue;
        }
      }
    }

    rejectedCount++;
  }

  return { verifiedQuotes, rejectedCount };
}
